-- ============================================================================
-- Memorial sites consolidation — run this ONCE in mary's Supabase project
-- (Dashboard → SQL Editor → New query → paste → Run).
--
-- mary's project becomes the single shared DB for all three memorial sites.
-- This is idempotent and safe to re-run. It does NOT touch mary's existing
-- 705 gallery rows / 12 tributes beyond tagging them site = 'mary'.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. Superset columns
--    mary/sandra had the leaner schema; mumbi had a couple extra columns.
--    Add the union so all three sites share one shape.
-- ----------------------------------------------------------------------------

-- tributes: add mumbi's columns + the site discriminator
alter table public.tributes add column if not exists tribute_photo_url text;
alter table public.tributes add column if not exists updated_at timestamptz default now();
alter table public.tributes add column if not exists site text default 'mary';

-- gallery_images: add mumbi's columns + the site discriminator
alter table public.gallery_images add column if not exists caption text;
alter table public.gallery_images add column if not exists display_order integer default 0;
alter table public.gallery_images add column if not exists site text default 'mary';

-- ----------------------------------------------------------------------------
-- 2. Backfill existing rows as 'mary', then lock the column down.
--    DEFAULT 'mary' stays so the currently-deployed mary app keeps inserting
--    correctly during the transition; sandra/mumbi apps always send an explicit
--    site, so the default never mislabels their rows.
-- ----------------------------------------------------------------------------
update public.tributes       set site = 'mary' where site is null;
update public.gallery_images set site = 'mary' where site is null;

alter table public.tributes       alter column site set not null;
alter table public.gallery_images alter column site set not null;

-- ----------------------------------------------------------------------------
-- 3. Indexes — every query is "this site, newest first".
-- ----------------------------------------------------------------------------
create index if not exists idx_tributes_site_created
  on public.tributes(site, created_at desc);
create index if not exists idx_gallery_site_created
  on public.gallery_images(site, created_at desc);

-- ----------------------------------------------------------------------------
-- 4. updated_at trigger for tributes (carried over from mumbi's schema).
-- ----------------------------------------------------------------------------
create or replace function public.update_updated_at_column()
returns trigger as $$
begin
  new.updated_at = now();
  return new;
end;
$$ language plpgsql;

drop trigger if exists update_tributes_updated_at on public.tributes;
create trigger update_tributes_updated_at
  before update on public.tributes
  for each row execute function public.update_updated_at_column();

-- ----------------------------------------------------------------------------
-- 5. Row-level security — unchanged intent: public read, anyone can insert.
--    (Re-declared idempotently in case any policy was missing.)
-- ----------------------------------------------------------------------------
alter table public.tributes       enable row level security;
alter table public.gallery_images enable row level security;

drop policy if exists "Public read tributes" on public.tributes;
create policy "Public read tributes" on public.tributes for select using (true);
drop policy if exists "Anyone can insert tributes" on public.tributes;
create policy "Anyone can insert tributes" on public.tributes for insert with check (true);

drop policy if exists "Public read gallery" on public.gallery_images;
create policy "Public read gallery" on public.gallery_images for select using (true);
drop policy if exists "Anyone can insert gallery images" on public.gallery_images;
create policy "Anyone can insert gallery images" on public.gallery_images for insert with check (true);

-- ----------------------------------------------------------------------------
-- 6. Storage buckets — mary/sandra upload to gallery-photos, mumbi to
--    tribute-photos. The shared project needs BOTH, public, with anon
--    read + insert.
-- ----------------------------------------------------------------------------
insert into storage.buckets (id, name, public)
  values ('gallery-photos', 'gallery-photos', true)
  on conflict (id) do update set public = true;
insert into storage.buckets (id, name, public)
  values ('tribute-photos', 'tribute-photos', true)
  on conflict (id) do update set public = true;

drop policy if exists "memorial_public_read_storage" on storage.objects;
create policy "memorial_public_read_storage"
  on storage.objects for select to anon, authenticated
  using (bucket_id in ('gallery-photos', 'tribute-photos'));

drop policy if exists "memorial_anon_upload_storage" on storage.objects;
create policy "memorial_anon_upload_storage"
  on storage.objects for insert to anon, authenticated
  with check (bucket_id in ('gallery-photos', 'tribute-photos'));

-- Done. After this runs, execute the migration script to bring sandra + mumbi
-- data into this project (see scripts/migrate-memorials.mjs).
