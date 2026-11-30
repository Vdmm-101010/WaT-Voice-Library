-- WaT Voice Library: repeatable Supabase setup for the TTS catalogue and private audio store.
-- This project already has this schema applied. Keep this file for reproducibility/documentation.
-- Run in Supabase SQL Editor only when setting up a fresh, dedicated WaT project.

create table if not exists public.wat_tts_catalog (
  catalog_id uuid primary key default gen_random_uuid(),
  language_code text not null check (language_code = any (array[
    'sr','be','ja','en','de','fr','es','uk','pl','it','pt',
    'cs','sk','hr','bs','bg','el','tr','ko','zh'
  ]::text[])),
  item_type text not null check (item_type in ('word','example')),
  text text not null check (char_length(btrim(text)) between 1 and 600),
  translation_uk text,
  status text not null default 'draft' check (status in ('draft','approved','disabled')),
  display_order integer not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create unique index if not exists wat_tts_catalog_language_type_text_uidx
  on public.wat_tts_catalog (language_code, item_type, lower(btrim(text)));
create index if not exists wat_tts_catalog_status_order_idx
  on public.wat_tts_catalog (status, language_code, item_type, display_order);

create table if not exists public.wat_audio_cache (
  cache_key text primary key,
  cache_scope text not null check (cache_scope in ('shared','user')),
  owner_id uuid references auth.users(id) on delete cascade,
  language_code text not null check (language_code = any (array[
    'sr','be','en','uk','pl','de','fr','es','it','pt',
    'cs','sk','hr','bs','bg','el','tr','ja','ko','zh'
  ]::text[])),
  normalized_text text not null check (char_length(normalized_text) between 1 and 600),
  text_hash text not null,
  voice_id text not null,
  model_id text not null default 'eleven_v4' check (model_id = 'eleven_v4'),
  bucket_name text not null default 'wat-audio',
  storage_path text not null unique,
  status text not null default 'processing' check (status in ('processing','ready','failed')),
  mime_type text not null default 'audio/mpeg' check (mime_type = 'audio/mpeg'),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  catalog_id uuid references public.wat_tts_catalog(catalog_id) on delete set null
);
alter table public.wat_audio_cache add column if not exists catalog_id uuid references public.wat_tts_catalog(catalog_id) on delete set null;
create index if not exists wat_audio_cache_catalog_id_idx
  on public.wat_audio_cache(catalog_id) where catalog_id is not null;
create index if not exists wat_audio_cache_language_status_idx
  on public.wat_audio_cache(language_code, status, created_at desc);

create table if not exists public.wat_tts_monthly_usage (
  usage_month date primary key,
  generated_characters integer not null default 0 check (generated_characters >= 0),
  generation_count integer not null default 0 check (generation_count >= 0),
  updated_at timestamptz not null default now(),
  check (usage_month = date_trunc('month', usage_month::timestamp with time zone)::date)
);

create table if not exists public.wat_tts_user_daily_usage (
  user_id uuid not null references auth.users(id) on delete cascade,
  usage_date date not null,
  generated_characters integer not null default 0 check (generated_characters >= 0),
  generation_count integer not null default 0 check (generation_count >= 0),
  updated_at timestamptz not null default now(),
  primary key (user_id, usage_date)
);

create table if not exists public.wat_tts_voice_config (
  language_code text primary key check (language_code = any (array[
    'sr','be','ja','en','de','fr','es','uk','pl','it','pt',
    'cs','sk','hr','bs','bg','el','tr','ko','zh'
  ]::text[])),
  voice_id text not null check (char_length(btrim(voice_id)) between 1 and 120),
  voice_name text,
  enabled boolean not null default false,
  sample_text text,
  updated_at timestamptz not null default now()
);

create table if not exists public.wat_tts_voice_samples (
  sample_id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users(id) on delete cascade,
  language_code text not null check (language_code = any (array['sr','be','ja','en','de','fr','es']::text[])),
  voice_id text not null,
  voice_name text,
  sample_text text not null check (char_length(btrim(sample_text)) between 1 and 600),
  storage_path text not null unique,
  created_at timestamptz not null default now()
);
create index if not exists wat_tts_voice_samples_owner_created_idx
  on public.wat_tts_voice_samples(owner_id, created_at desc);

alter table public.wat_tts_catalog enable row level security;
alter table public.wat_audio_cache enable row level security;
alter table public.wat_tts_monthly_usage enable row level security;
alter table public.wat_tts_user_daily_usage enable row level security;
alter table public.wat_tts_voice_config enable row level security;
alter table public.wat_tts_voice_samples enable row level security;

revoke all on table public.wat_tts_catalog, public.wat_audio_cache,
  public.wat_tts_monthly_usage, public.wat_tts_user_daily_usage,
  public.wat_tts_voice_config, public.wat_tts_voice_samples
  from anon, authenticated;

grant select, insert, update, delete on table public.wat_tts_catalog,
  public.wat_audio_cache, public.wat_tts_monthly_usage,
  public.wat_tts_user_daily_usage, public.wat_tts_voice_config,
  public.wat_tts_voice_samples to service_role;

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('wat-audio', 'wat-audio', false, 5242880, array['audio/mpeg'])
on conflict (id) do nothing;

create or replace function public.reserve_wat_tts_budget(
  p_user_id uuid,
  p_usage_month date,
  p_usage_date date,
  p_characters integer,
  p_monthly_limit integer,
  p_daily_character_limit integer,
  p_daily_generation_limit integer
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $function$
declare
  affected_rows integer;
begin
  if p_user_id is null
     or p_characters is null or p_characters < 1
     or p_monthly_limit is null or p_monthly_limit < 1
     or p_daily_character_limit is null or p_daily_character_limit < 1
     or p_daily_generation_limit is null or p_daily_generation_limit < 1
     or p_usage_date is null
     or p_usage_month <> date_trunc('month', p_usage_date)::date
     or p_usage_date <> current_date then
    return false;
  end if;

  insert into public.wat_tts_user_daily_usage (
    user_id, usage_date, generated_characters, generation_count
  )
  values (p_user_id, p_usage_date, p_characters, 1)
  on conflict (user_id, usage_date) do update
    set generated_characters =
          public.wat_tts_user_daily_usage.generated_characters + excluded.generated_characters,
        generation_count =
          public.wat_tts_user_daily_usage.generation_count + 1,
        updated_at = now()
    where public.wat_tts_user_daily_usage.generated_characters + excluded.generated_characters
            <= p_daily_character_limit
      and public.wat_tts_user_daily_usage.generation_count + 1
            <= p_daily_generation_limit;

  get diagnostics affected_rows = row_count;
  if affected_rows <> 1 then
    return false;
  end if;

  insert into public.wat_tts_monthly_usage (
    usage_month, generated_characters, generation_count
  )
  values (p_usage_month, p_characters, 1)
  on conflict (usage_month) do update
    set generated_characters =
          public.wat_tts_monthly_usage.generated_characters + excluded.generated_characters,
        generation_count =
          public.wat_tts_monthly_usage.generation_count + 1,
        updated_at = now()
    where public.wat_tts_monthly_usage.generated_characters + excluded.generated_characters
            <= p_monthly_limit;

  get diagnostics affected_rows = row_count;
  if affected_rows <> 1 then
    update public.wat_tts_user_daily_usage
      set generated_characters = greatest(0, generated_characters - p_characters),
          generation_count = greatest(0, generation_count - 1),
          updated_at = now()
    where user_id = p_user_id and usage_date = p_usage_date;
    return false;
  end if;

  return true;
end;
$function$;

create or replace function public.release_wat_tts_budget(
  p_user_id uuid,
  p_usage_month date,
  p_usage_date date,
  p_characters integer
)
returns void
language plpgsql
security definer
set search_path = ''
as $function$
begin
  if p_characters is null or p_characters < 1 then
    return;
  end if;

  update public.wat_tts_monthly_usage
    set generated_characters = greatest(0, generated_characters - p_characters),
        generation_count = greatest(0, generation_count - 1),
        updated_at = now()
  where usage_month = p_usage_month;

  update public.wat_tts_user_daily_usage
    set generated_characters = greatest(0, generated_characters - p_characters),
        generation_count = greatest(0, generation_count - 1),
        updated_at = now()
  where user_id = p_user_id and usage_date = p_usage_date;
end;
$function$;

revoke all on function public.reserve_wat_tts_budget(uuid,date,date,integer,integer,integer,integer) from public, anon, authenticated;
revoke all on function public.release_wat_tts_budget(uuid,date,date,integer) from public, anon, authenticated;
grant execute on function public.reserve_wat_tts_budget(uuid,date,date,integer,integer,integer,integer) to service_role;
grant execute on function public.release_wat_tts_budget(uuid,date,date,integer) to service_role;
