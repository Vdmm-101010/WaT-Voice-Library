import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";

const PROJECT_URL = Deno.env.get("SUPABASE_URL")!;
const SECRET_KEYS = JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") ?? "{}");
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? SECRET_KEYS.default;
const PUBLISHABLE_KEYS = JSON.parse(Deno.env.get("SUPABASE_PUBLISHABLE_KEYS") ?? "{}");
const ANON_KEY = Deno.env.get("SUPABASE_ANON_KEY") ?? PUBLISHABLE_KEYS.default;
const BUCKET = "wat-audio";
const MODEL_ID = "eleven_v4";
const MAX_TEXT_LENGTH = 600;
const MAX_BATCH_ITEMS = 5;
const SUPPORTED_LANGUAGES = new Set([
  "sr", "be", "en", "uk", "pl", "de", "fr", "es", "it", "pt",
  "cs", "sk", "hr", "bs", "bg", "el", "tr", "ja", "ko", "zh",
]);
const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

type CatalogRow = {
  catalog_id: string;
  language_code: string;
  item_type: "word" | "example";
  text: string;
  translation_uk: string | null;
  status: "draft" | "approved" | "disabled";
};

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

async function sha256(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

function isUuid(value: unknown): value is string {
  return typeof value === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

function safeErrorMessage(error: unknown): string {
  if (error instanceof Error) return error.message.slice(0, 350);
  return "Unknown error";
}

async function makeSignedUrl(admin: ReturnType<typeof createClient>, storagePath: string) {
  const { data, error } = await admin.storage.from(BUCKET).createSignedUrl(storagePath, 3600);
  if (error || !data?.signedUrl) throw error ?? new Error("Could not create a playback URL.");
  return data.signedUrl;
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);

  try {
    if (!PROJECT_URL || !SERVICE_KEY || !ANON_KEY) {
      return json({ error: "Supabase server configuration is incomplete." }, 500);
    }

    const authHeader = req.headers.get("Authorization") ?? "";
    const token = authHeader.replace(/^Bearer\s+/i, "");
    if (!token || token === authHeader) return json({ error: "Sign in is required." }, 401);

    const userClient = createClient(PROJECT_URL, ANON_KEY, {
      global: { headers: { Authorization: "Bearer " + token } },
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const { data: authData, error: authError } = await userClient.auth.getUser(token);
    if (authError || !authData.user) {
      return json({ error: "Your session is invalid or expired." }, 401);
    }
    const userId = authData.user.id;

    let body: Record<string, unknown>;
    try {
      body = await req.json();
    } catch {
      return json({ error: "Invalid JSON body." }, 400);
    }

    const apiKey = Deno.env.get("ELEVENLABS_API_KEY");
    if (!apiKey) {
      return json({ error: "Voice generation is not activated yet. The ElevenLabs API key has not been configured." }, 503);
    }

    let voiceMap: Record<string, string> = {};
    try {
      voiceMap = JSON.parse(Deno.env.get("WAT_TTS_VOICES") ?? "{}");
    } catch {
      return json({ error: "The server voice map is not valid JSON." }, 500);
    }

    const admin = createClient(PROJECT_URL, SERVICE_KEY, {
      auth: { persistSession: false, autoRefreshToken: false },
    });

    const usageDate = new Date().toISOString().slice(0, 10);
    const usageMonth = usageDate.slice(0, 7) + "-01";
    const monthlyLimit = Math.max(1, Number(Deno.env.get("WAT_TTS_MONTHLY_CHARACTER_LIMIT") ?? "2500"));
    const dailyCharacterLimit = Math.max(1, Number(Deno.env.get("WAT_TTS_USER_DAILY_CHARACTER_LIMIT") ?? "500"));
    const dailyGenerationLimit = Math.max(1, Number(Deno.env.get("WAT_TTS_USER_DAILY_GENERATION_LIMIT") ?? "20"));

    async function createOrGetAudio(input: {
      text: string;
      languageCode: string;
      catalog?: CatalogRow;
    }) {
      const text = input.text.trim().normalize("NFC");
      const languageCode = input.languageCode;
      const catalog = input.catalog;

      if (!text || text.length > MAX_TEXT_LENGTH) {
        return { ok: false, error: "Text must contain 1–600 characters." };
      }
      if (!SUPPORTED_LANGUAGES.has(languageCode)) {
        return { ok: false, error: "This language is not enabled in WaT TTS." };
      }

      const { data: configuredVoice, error: voiceConfigError } = await admin
        .from("wat_tts_voice_config")
        .select("voice_id, enabled")
        .eq("language_code", languageCode)
        .maybeSingle();
      if (voiceConfigError) throw voiceConfigError;
      const databaseVoiceId = configuredVoice?.enabled === true ? String(configuredVoice.voice_id ?? "").trim() : "";
      const voiceId = databaseVoiceId || (typeof voiceMap[languageCode] === "string" ? voiceMap[languageCode].trim() : "");
      if (!voiceId) {
        return { ok: false, error: "A reviewed voice has not been selected for this language yet." };
      }

      // Catalog entries are shared across users. Free text remains private to its owner.
      const cacheScope = catalog ? "shared" : "user";
      const cacheKeyInput = catalog
        ? ["shared", languageCode, text, voiceId, MODEL_ID].join("|")
        : ["user", userId, languageCode, text, voiceId, MODEL_ID].join("|");
      const cacheKey = await sha256(cacheKeyInput);

      const { data: existing, error: lookupError } = await admin
        .from("wat_audio_cache")
        .select("cache_key, storage_path, status")
        .eq("cache_key", cacheKey)
        .maybeSingle();
      if (lookupError) throw lookupError;

      let cacheNeedsRegeneration = false;
      if (existing?.status === "ready") {
        try {
          const audioUrl = await makeSignedUrl(admin, existing.storage_path);
          return { ok: true, audio_url: audioUrl, cache_hit: true, language_code: languageCode };
        } catch {
          // Regenerate a missing or stale audio object without inserting a duplicate cache row.
          cacheNeedsRegeneration = true;
        }
      }

      if (existing?.status === "processing") {
        for (let i = 0; i < 4; i++) {
          await new Promise((resolve) => setTimeout(resolve, 700));
          const { data: check } = await admin
            .from("wat_audio_cache")
            .select("storage_path,status")
            .eq("cache_key", cacheKey)
            .maybeSingle();

          if (check?.status === "ready") {
            const audioUrl = await makeSignedUrl(admin, check.storage_path);
            return { ok: true, audio_url: audioUrl, cache_hit: true, language_code: languageCode };
          }
          if (check?.status === "failed") break;
        }
        return { ok: false, status: 409, error: "This audio is already being prepared. Retry shortly." };
      }

      const { data: reserved, error: reserveError } = await admin.rpc("reserve_wat_tts_budget", {
        p_user_id: userId,
        p_usage_month: usageMonth,
        p_usage_date: usageDate,
        p_characters: text.length,
        p_monthly_limit: monthlyLimit,
        p_daily_character_limit: dailyCharacterLimit,
        p_daily_generation_limit: dailyGenerationLimit,
      });
      if (reserveError) throw reserveError;
      if (reserved !== true) {
        return { ok: false, status: 429, error: "The WaT voice-generation limit has been reached. Saved audio still works." };
      }

      const storagePath = catalog
        ? "shared/" + languageCode + "/" + cacheKey + ".mp3"
        : userId + "/" + languageCode + "/" + cacheKey + ".mp3";

      if (existing?.status === "failed" || cacheNeedsRegeneration) {
        const { error } = await admin.from("wat_audio_cache").update({
          catalog_id: catalog?.catalog_id ?? null,
          cache_scope: cacheScope,
          owner_id: catalog ? null : userId,
          status: "processing",
          storage_path: storagePath,
          updated_at: new Date().toISOString(),
        }).eq("cache_key", cacheKey);
        if (error) {
          await admin.rpc("release_wat_tts_budget", {
            p_user_id: userId,
            p_usage_month: usageMonth,
            p_usage_date: usageDate,
            p_characters: text.length,
          });
          throw error;
        }
      } else {
        const { error } = await admin.from("wat_audio_cache").insert({
          cache_key: cacheKey,
          cache_scope: cacheScope,
          owner_id: catalog ? null : userId,
          catalog_id: catalog?.catalog_id ?? null,
          language_code: languageCode,
          normalized_text: text,
          text_hash: await sha256(text),
          voice_id: voiceId,
          model_id: MODEL_ID,
          bucket_name: BUCKET,
          storage_path: storagePath,
          status: "processing",
        });
        if (error) {
          await admin.rpc("release_wat_tts_budget", {
            p_user_id: userId,
            p_usage_month: usageMonth,
            p_usage_date: usageDate,
            p_characters: text.length,
          });
          if (error.code === "23505") {
            return { ok: false, status: 409, error: "This audio is already being prepared. Retry shortly." };
          }
          throw error;
        }
      }

      try {
        const providerResponse = await fetch(
          "https://api.elevenlabs.io/v1/text-to-speech/" + encodeURIComponent(voiceId) + "?output_format=mp3_44100_128",
          {
            method: "POST",
            headers: {
              "xi-api-key": apiKey,
              "Content-Type": "application/json",
              "Accept": "audio/mpeg",
            },
            body: JSON.stringify({
              text,
              model_id: MODEL_ID,
              language_code: languageCode,
            }),
          },
        );

        if (!providerResponse.ok) {
          const detail = (await providerResponse.text()).slice(0, 350);
          throw new Error("ElevenLabs returned " + providerResponse.status + ": " + detail);
        }

        const audioBytes = await providerResponse.arrayBuffer();
        if (audioBytes.byteLength < 100) throw new Error("Generated audio response was unexpectedly small.");

        const { error: uploadError } = await admin.storage.from(BUCKET).upload(
          storagePath,
          new Blob([audioBytes], { type: "audio/mpeg" }),
          { contentType: "audio/mpeg", upsert: true, cacheControl: "31536000" },
        );
        if (uploadError) throw uploadError;

        const { error: readyError } = await admin.from("wat_audio_cache").update({
          status: "ready",
          updated_at: new Date().toISOString(),
        }).eq("cache_key", cacheKey);
        if (readyError) throw readyError;

        const audioUrl = await makeSignedUrl(admin, storagePath);
        return { ok: true, audio_url: audioUrl, cache_hit: false, language_code: languageCode };
      } catch (generationError) {
        await admin.from("wat_audio_cache").update({
          status: "failed",
          updated_at: new Date().toISOString(),
        }).eq("cache_key", cacheKey);
        await admin.rpc("release_wat_tts_budget", {
          p_user_id: userId,
          p_usage_month: usageMonth,
          p_usage_date: usageDate,
          p_characters: text.length,
        });
        console.error("WaT TTS generation failed:", safeErrorMessage(generationError));
        return { ok: false, status: 502, error: "Audio generation failed. Check the configured voice and try again." };
      }
    }

    const ids = Array.isArray(body.catalog_ids)
      ? body.catalog_ids
      : (isUuid(body.catalog_id) ? [body.catalog_id] : null);

    if (ids !== null) {
      if (ids.length < 1 || ids.length > MAX_BATCH_ITEMS || !ids.every(isUuid)) {
        return json({ error: "A batch must contain 1–5 valid catalog IDs." }, 400);
      }

      const results = [];
      for (const catalogId of [...new Set(ids as string[])]) {
        const { data: catalog, error } = await admin
          .from("wat_tts_catalog")
          .select("catalog_id,language_code,item_type,text,translation_uk,status")
          .eq("catalog_id", catalogId)
          .eq("status", "approved")
          .maybeSingle();

        if (error) {
          results.push({ catalog_id: catalogId, ok: false, error: "Could not read the audio catalog." });
          continue;
        }
        if (!catalog) {
          results.push({ catalog_id: catalogId, ok: false, error: "Catalog item was not found or is not approved." });
          continue;
        }

        const result = await createOrGetAudio({
          text: (catalog as CatalogRow).text,
          languageCode: (catalog as CatalogRow).language_code,
          catalog: catalog as CatalogRow,
        });
        results.push({ catalog_id: catalogId, ...result });
      }

      return json({
        model_id: MODEL_ID,
        requested: results.length,
        generated_or_cached: results.filter((r) => r.ok).length,
        results,
      });
    }

    if (typeof body.text !== "string" || typeof body.language_code !== "string") {
      return json({ error: "Send either text + language_code or approved catalog_id(s)." }, 400);
    }

    const privateResult = await createOrGetAudio({
      text: body.text,
      languageCode: body.language_code,
    });
    return json(privateResult, privateResult.ok ? 200 : (privateResult.status ?? 400));
  } catch (error) {
    console.error("wat-tts error:", safeErrorMessage(error));
    return json({ error: "The audio service encountered a server error." }, 500);
  }
});
