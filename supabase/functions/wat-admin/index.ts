import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";

const PROJECT_URL = Deno.env.get("SUPABASE_URL")!;
const SECRET_KEYS = JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") ?? "{}");
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? SECRET_KEYS.default;
const PUBLISHABLE_KEYS = JSON.parse(Deno.env.get("SUPABASE_PUBLISHABLE_KEYS") ?? "{}");
const ANON_KEY = Deno.env.get("SUPABASE_ANON_KEY") ?? PUBLISHABLE_KEYS.default;
const BUCKET = "wat-audio";
const MODEL_ID = "eleven_v4";
const LANGUAGES = new Set(["sr", "be", "ja", "en", "de", "fr", "es"]);
const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

function safeError(error: unknown) {
  return error instanceof Error ? error.message.slice(0, 350) : "Unknown error";
}

function isUuid(value: unknown): value is string {
  return typeof value === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

async function signedUrl(admin: ReturnType<typeof createClient>, path: string) {
  const { data, error } = await admin.storage.from(BUCKET).createSignedUrl(path, 3600);
  if (error || !data?.signedUrl) throw error ?? new Error("Could not sign audio URL.");
  return data.signedUrl;
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);

  try {
    if (!PROJECT_URL || !SERVICE_KEY || !ANON_KEY) {
      return json({ error: "Supabase server configuration is incomplete." }, 500);
    }

    const authorization = req.headers.get("Authorization") ?? "";
    const token = authorization.replace(/^Bearer\s+/i, "");
    if (!token || token === authorization) return json({ error: "Sign in is required." }, 401);

    const userClient = createClient(PROJECT_URL, ANON_KEY, {
      global: { headers: { Authorization: "Bearer " + token } },
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const { data: authData, error: authError } = await userClient.auth.getUser(token);
    if (authError || !authData.user) return json({ error: "Your session is invalid or expired." }, 401);
    const user = authData.user;

    const adminIds = (Deno.env.get("WAT_ADMIN_USER_IDS") ?? "")
      .split(",").map((value) => value.trim()).filter(Boolean);
    if (adminIds.length === 0) {
      return json({
        code: "ADMIN_NOT_CONFIGURED",
        error: "Admin access has not been configured. Add your Supabase Auth user UUID to the WAT_ADMIN_USER_IDS Edge Function secret.",
      }, 503);
    }
    if (!adminIds.includes(user.id)) return json({ error: "This account is not allowed to manage the WaT voice library." }, 403);

    let body: Record<string, unknown>;
    try { body = await req.json(); } catch { return json({ error: "Invalid JSON body." }, 400); }

    const action = typeof body.action === "string" ? body.action : "";
    const admin = createClient(PROJECT_URL, SERVICE_KEY, {
      auth: { persistSession: false, autoRefreshToken: false },
    });

    if (action === "dashboard") {
      const [catalog, ready, failed, voiceRows, month, daily] = await Promise.all([
        admin.from("wat_tts_catalog").select("*", { count: "exact", head: true }),
        admin.from("wat_audio_cache").select("*", { count: "exact", head: true }).eq("status", "ready"),
        admin.from("wat_audio_cache").select("*", { count: "exact", head: true }).eq("status", "failed"),
        admin.from("wat_tts_voice_config").select("language_code,voice_id,voice_name,enabled,updated_at").order("language_code"),
        admin.from("wat_tts_monthly_usage").select("*").eq("usage_month", new Date().toISOString().slice(0, 7) + "-01").maybeSingle(),
        admin.from("wat_tts_user_daily_usage").select("*").eq("user_id", user.id).eq("usage_date", new Date().toISOString().slice(0, 10)).maybeSingle(),
      ]);
      for (const result of [catalog, ready, failed, voiceRows, month, daily]) {
        if (result.error) throw result.error;
      }
      return json({
        ok: true,
        model_id: MODEL_ID,
        api_key_configured: Boolean(Deno.env.get("ELEVENLABS_API_KEY")),
        counts: {
          catalog: catalog.count ?? 0,
          audio_ready: ready.count ?? 0,
          audio_failed: failed.count ?? 0,
        },
        voices: voiceRows.data ?? [],
        usage: {
          month: month.data ?? { generated_characters: 0, generation_count: 0 },
          current_user_today: daily.data ?? { generated_characters: 0, generation_count: 0 },
          monthly_limit: Number(Deno.env.get("WAT_TTS_MONTHLY_CHARACTER_LIMIT") ?? "2500"),
          daily_character_limit: Number(Deno.env.get("WAT_TTS_USER_DAILY_CHARACTER_LIMIT") ?? "500"),
          daily_generation_limit: Number(Deno.env.get("WAT_TTS_USER_DAILY_GENERATION_LIMIT") ?? "20"),
        },
      });
    }

    if (action === "catalog.list") {
      const { data, error } = await admin.from("wat_tts_catalog")
        .select("*").order("language_code").order("item_type").order("display_order").limit(500);
      if (error) throw error;
      return json({ ok: true, items: data ?? [] });
    }

    if (action === "catalog.import") {
      if (!Array.isArray(body.items) || body.items.length < 1 || body.items.length > 200) {
        return json({ error: "Import must contain 1–200 catalog items." }, 400);
      }
      const normalized = body.items.map((raw) => {
        const item = raw as Record<string, unknown>;
        return {
          language_code: String(item.language_code ?? ""),
          item_type: String(item.item_type ?? ""),
          text: String(item.text ?? "").trim(),
          translation_uk: typeof item.translation_uk === "string" ? item.translation_uk.trim() : null,
          status: "draft",
          display_order: Number.isInteger(item.display_order) ? Number(item.display_order) : 0,
        };
      });
      const invalid = normalized.find((item) =>
        !LANGUAGES.has(item.language_code) ||
        !["word", "example"].includes(item.item_type) ||
        !item.text || item.text.length > 600
      );
      if (invalid) return json({ error: "Import includes an invalid language, item type, or text." }, 400);

      const { data: existing, error: existingError } = await admin
        .from("wat_tts_catalog").select("language_code,item_type,text").limit(2000);
      if (existingError) throw existingError;
      const key = (item: { language_code: string; item_type: string; text: string }) =>
        item.language_code + "|" + item.item_type + "|" + item.text.trim().toLocaleLowerCase();
      const known = new Set((existing ?? []).map(key));
      const unique = normalized.filter((item) => {
        const k = key(item);
        if (known.has(k)) return false;
        known.add(k);
        return true;
      });
      if (unique.length === 0) return json({ ok: true, inserted: 0, skipped: normalized.length });
      const { error: insertError } = await admin.from("wat_tts_catalog").insert(unique);
      if (insertError) throw insertError;
      return json({ ok: true, inserted: unique.length, skipped: normalized.length - unique.length });
    }

    if (action === "catalog.add") {
      const language_code = String(body.language_code ?? "");
      const item_type = String(body.item_type ?? "");
      const text = String(body.text ?? "").trim();
      const translation_uk = typeof body.translation_uk === "string" ? body.translation_uk.trim() : null;
      if (!LANGUAGES.has(language_code) || !["word", "example"].includes(item_type) || !text || text.length > 600) {
        return json({ error: "Check the language, item type, and text (1–600 characters)." }, 400);
      }
      const { data, error } = await admin.from("wat_tts_catalog")
        .insert({ language_code, item_type, text, translation_uk, status: "draft" }).select("*").single();
      if (error) throw error;
      return json({ ok: true, item: data });
    }

    if (action === "catalog.update") {
      const catalog_id = body.catalog_id;
      const patch: Record<string, unknown> = {};
      if (typeof body.text === "string") {
        const text = body.text.trim();
        if (!text || text.length > 600) return json({ error: "Text must contain 1–600 characters." }, 400);
        patch.text = text;
      }
      if (typeof body.translation_uk === "string") patch.translation_uk = body.translation_uk.trim();
      if (Object.keys(patch).length === 0 || !isUuid(catalog_id)) return json({ error: "No valid catalog changes supplied." }, 400);
      patch.updated_at = new Date().toISOString();
      const { data, error } = await admin.from("wat_tts_catalog").update(patch).eq("catalog_id", catalog_id).select("*").single();
      if (error) throw error;
      return json({ ok: true, item: data });
    }

    if (action === "catalog.status") {
      const ids = Array.isArray(body.catalog_ids) ? body.catalog_ids : [body.catalog_id];
      const status = body.status;
      if (!ids.length || ids.length > 200 || !ids.every(isUuid) || !["draft", "approved", "disabled"].includes(String(status))) {
        return json({ error: "Select 1–200 valid catalog items and a valid status." }, 400);
      }
      const { data, error } = await admin.from("wat_tts_catalog")
        .update({ status, updated_at: new Date().toISOString() }).in("catalog_id", ids).select("catalog_id,status");
      if (error) throw error;
      return json({ ok: true, updated: data?.length ?? 0, items: data ?? [] });
    }

    if (action === "voices.list") {
      const { data, error } = await admin.from("wat_tts_voice_config")
        .select("language_code,voice_id,voice_name,enabled,sample_text,updated_at").order("language_code");
      if (error) throw error;
      return json({ ok: true, voices: data ?? [] });
    }

    if (action === "voices.save") {
      const language_code = String(body.language_code ?? "");
      const voice_id = String(body.voice_id ?? "").trim();
      const voice_name = typeof body.voice_name === "string" ? body.voice_name.trim() : null;
      const sample_text = typeof body.sample_text === "string" ? body.sample_text.trim() : null;
      if (!LANGUAGES.has(language_code) || voice_id.length < 3 || voice_id.length > 120) {
        return json({ error: "Choose one of the seven launch languages and enter a valid Voice ID." }, 400);
      }
      if (!Deno.env.get("ELEVENLABS_API_KEY")) return json({ error: "Add ELEVENLABS_API_KEY to Supabase Edge Function secrets first." }, 503);
      const { data, error } = await admin.from("wat_tts_voice_config").upsert({
        language_code, voice_id, voice_name, sample_text, enabled: true, updated_at: new Date().toISOString(),
      }, { onConflict: "language_code" }).select("language_code,voice_id,voice_name,enabled,sample_text,updated_at").single();
      if (error) throw error;
      return json({ ok: true, voice: data });
    }

    if (action === "voices.disable") {
      const language_code = String(body.language_code ?? "");
      if (!LANGUAGES.has(language_code)) return json({ error: "Unsupported language." }, 400);
      const { data, error } = await admin.from("wat_tts_voice_config")
        .update({ enabled: false, updated_at: new Date().toISOString() })
        .eq("language_code", language_code).select("language_code,enabled").single();
      if (error) throw error;
      return json({ ok: true, voice: data });
    }

    if (action === "voices.test") {
      const language_code = String(body.language_code ?? "");
      const voice_id = String(body.voice_id ?? "").trim();
      const voice_name = typeof body.voice_name === "string" ? body.voice_name.trim() : null;
      const sample_text = typeof body.text === "string" ? body.text.trim().normalize("NFC") : "";
      if (!LANGUAGES.has(language_code) || voice_id.length < 3 || voice_id.length > 120 || !sample_text || sample_text.length > 600) {
        return json({ error: "Enter a valid language, Voice ID, and sample text (1–600 characters)." }, 400);
      }
      const apiKey = Deno.env.get("ELEVENLABS_API_KEY");
      if (!apiKey) return json({ error: "Add ELEVENLABS_API_KEY to Supabase Edge Function secrets first." }, 503);

      const usageDate = new Date().toISOString().slice(0, 10);
      const usageMonth = usageDate.slice(0, 7) + "-01";
      const monthlyLimit = Math.max(1, Number(Deno.env.get("WAT_TTS_MONTHLY_CHARACTER_LIMIT") ?? "2500"));
      const dailyCharacterLimit = Math.max(1, Number(Deno.env.get("WAT_TTS_USER_DAILY_CHARACTER_LIMIT") ?? "500"));
      const dailyGenerationLimit = Math.max(1, Number(Deno.env.get("WAT_TTS_USER_DAILY_GENERATION_LIMIT") ?? "20"));
      const { data: reserved, error: reserveError } = await admin.rpc("reserve_wat_tts_budget", {
        p_user_id: user.id, p_usage_month: usageMonth, p_usage_date: usageDate,
        p_characters: sample_text.length, p_monthly_limit: monthlyLimit,
        p_daily_character_limit: dailyCharacterLimit, p_daily_generation_limit: dailyGenerationLimit,
      });
      if (reserveError) throw reserveError;
      if (reserved !== true) return json({ error: "The WaT test-generation limit has been reached." }, 429);

      const sample_id = crypto.randomUUID();
      const storage_path = "samples/" + user.id + "/" + language_code + "/" + sample_id + ".mp3";
      try {
        const response = await fetch(
          "https://api.elevenlabs.io/v1/text-to-speech/" + encodeURIComponent(voice_id) + "?output_format=mp3_44100_128",
          {
            method: "POST",
            headers: { "xi-api-key": apiKey, "Content-Type": "application/json", "Accept": "audio/mpeg" },
            body: JSON.stringify({ text: sample_text, model_id: MODEL_ID, language_code }),
          },
        );
        if (!response.ok) {
          const detail = (await response.text()).slice(0, 250);
          throw new Error("ElevenLabs returned " + response.status + ": " + detail);
        }
        const bytes = await response.arrayBuffer();
        if (bytes.byteLength < 100) throw new Error("The generated sample was unexpectedly small.");
        const { error: uploadError } = await admin.storage.from(BUCKET).upload(
          storage_path, new Blob([bytes], { type: "audio/mpeg" }),
          { contentType: "audio/mpeg", upsert: false, cacheControl: "86400" },
        );
        if (uploadError) throw uploadError;
        const { error: rowError } = await admin.from("wat_tts_voice_samples").insert({
          sample_id, owner_id: user.id, language_code, voice_id, voice_name, sample_text, storage_path,
        });
        if (rowError) throw rowError;
        return json({ ok: true, sample_id, audio_url: await signedUrl(admin, storage_path), characters_charged: sample_text.length });
      } catch (error) {
        await admin.storage.from(BUCKET).remove([storage_path]);
        await admin.rpc("release_wat_tts_budget", {
          p_user_id: user.id, p_usage_month: usageMonth, p_usage_date: usageDate, p_characters: sample_text.length,
        });
        console.error("Voice test failed:", safeError(error));
        return json({ error: "Voice test failed. Check the Voice ID, supported language, and provider response." }, 502);
      }
    }

    if (action === "audio.list") {
      const [cache, samples] = await Promise.all([
        admin.from("wat_audio_cache").select("cache_key,cache_scope,owner_id,language_code,normalized_text,voice_id,model_id,storage_path,status,created_at").order("created_at", { ascending: false }).limit(100),
        admin.from("wat_tts_voice_samples").select("sample_id,language_code,voice_id,voice_name,sample_text,storage_path,created_at").eq("owner_id", user.id).order("created_at", { ascending: false }).limit(50),
      ]);
      if (cache.error) throw cache.error;
      if (samples.error) throw samples.error;
      const cacheRows = await Promise.all((cache.data ?? []).map(async (row) => ({
        ...row,
        audio_url: row.status === "ready" ? await signedUrl(admin, row.storage_path).catch(() => null) : null,
      })));
      const sampleRows = await Promise.all((samples.data ?? []).map(async (row) => ({
        ...row,
        audio_url: await signedUrl(admin, row.storage_path).catch(() => null),
      })));
      return json({ ok: true, cache: cacheRows, samples: sampleRows });
    }

    if (action === "audio.delete_sample") {
      const sample_id = body.sample_id;
      if (!isUuid(sample_id)) return json({ error: "Invalid sample ID." }, 400);
      const { data: sample, error: readError } = await admin.from("wat_tts_voice_samples")
        .select("sample_id,storage_path").eq("sample_id", sample_id).eq("owner_id", user.id).maybeSingle();
      if (readError) throw readError;
      if (!sample) return json({ error: "Sample not found." }, 404);
      const { error: storageError } = await admin.storage.from(BUCKET).remove([sample.storage_path]);
      if (storageError) throw storageError;
      const { error: deleteError } = await admin.from("wat_tts_voice_samples")
        .delete().eq("sample_id", sample_id).eq("owner_id", user.id);
      if (deleteError) throw deleteError;
      return json({ ok: true });
    }

    return json({ error: "Unknown admin action." }, 400);
  } catch (error) {
    console.error("wat-admin error:", safeError(error));
    return json({ error: "The WaT voice admin service encountered a server error." }, 500);
  }
});
