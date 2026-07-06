// ============================================================================
// One-time migration: copy sandra + mumbi content into mary's shared Supabase
// project, tagging every row with its site slug and re-homing storage files so
// the old projects can be shut down afterwards.
//
// PREREQUISITES
//   1. Run consolidate-memorials.sql in mary's Supabase project first.
//   2. Un-pause the sandra + mumbi projects (their hosts must resolve).
//
// RUN (from the mary-wanjiku repo root):
//   node scripts/migrate-memorials.mjs            # migrate everything
//   node scripts/migrate-memorials.mjs sandra     # just one source
//   DRY_RUN=1 node scripts/migrate-memorials.mjs  # read + report, write nothing
//   FORCE=1 node scripts/migrate-memorials.mjs    # migrate even if target already
//                                                 # has rows for that site
//
// Safe to re-run: storage uploads use upsert, and each source is skipped if the
// target already has rows for it (unless FORCE=1).
// ============================================================================

import { createClient } from '@supabase/supabase-js';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

// --- Target: mary's project (the shared DB) ---------------------------------
const TARGET = {
  url: 'https://yqltkrtzbglehoabnrrn.supabase.co',
  key: 'sb_publishable_Z23O_Fe5ntEnyCQS_7NtCA_fSkwSxdn',
};

// --- Sources (anon/publishable keys — same ones the client apps ship) -------
const SOURCES = [
  {
    slug: 'sandra',
    url: 'https://nqohjfljgnzyjqbhypmr.supabase.co',
    key: 'sb_publishable_0HQx85nh8Nvp2PSjZMHbSg_TMzWopQb',
    repoPublicDir: 'C:/Users/Oliver/Documents/sandra/public',
  },
  {
    slug: 'mumbi',
    url: 'https://yttvnzldiuozyxmxplcp.supabase.co',
    key: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Inl0dHZuemxkaXVvenl4bXhwbGNwIiwicm9sZSI6ImFub24iLCJpYXQiOjE3NjMzNTM2NzgsImV4cCI6MjA3ODkyOTY3OH0.DXiuL6jzhoItLsYgckU92KyRKeEcxANOZTzwyB8wYUQ',
    repoPublicDir: 'C:/Users/Oliver/Documents/mumbi/public',
  },
];

// Everything lands in one gallery bucket in the target, namespaced by slug.
const TARGET_GALLERY_BUCKET = 'gallery-photos';

const DRY_RUN = process.env.DRY_RUN === '1';
const FORCE = process.env.FORCE === '1';
const onlySlug = process.argv[2]; // optional: run a single source

const target = createClient(TARGET.url, TARGET.key, {
  auth: { persistSession: false },
});

// --- helpers ----------------------------------------------------------------

// Read every row from a table, paging past the 1000-row PostgREST cap.
async function readAll(client, table) {
  const pageSize = 1000;
  let from = 0;
  const rows = [];
  for (;;) {
    const { data, error } = await client
      .from(table)
      .select('*')
      .order('created_at', { ascending: true })
      .range(from, from + pageSize - 1);
    if (error) throw new Error(`read ${table}: ${error.message}`);
    if (!data || data.length === 0) break;
    rows.push(...data);
    if (data.length < pageSize) break;
    from += pageSize;
  }
  return rows;
}

function guessContentType(name) {
  const ext = name.split('.').pop()?.toLowerCase();
  return (
    {
      jpg: 'image/jpeg',
      jpeg: 'image/jpeg',
      png: 'image/png',
      webp: 'image/webp',
      gif: 'image/gif',
      mp4: 'video/mp4',
      webm: 'video/webm',
      mov: 'video/quicktime',
      ogg: 'video/ogg',
    }[ext] || 'application/octet-stream'
  );
}

// Resolve a gallery row's bytes -> re-upload to target -> return the new public
// URL. Returns null when the file is external (keep the URL as-is).
async function rehomeFile(source, row) {
  const publicUrl = row.public_url || '';
  const baseName = (row.storage_path || publicUrl).split('/').pop() || `file-${row.id}`;
  const targetPath = `${source.slug}/${baseName}`;

  let bytes; // Uint8Array
  if (/^https?:\/\//i.test(publicUrl)) {
    // External host (e.g. Cloudinary) — leave it alone, no copy needed.
    if (!publicUrl.includes('.supabase.co')) return null;
    const res = await fetch(publicUrl);
    if (!res.ok) throw new Error(`download ${publicUrl} -> HTTP ${res.status}`);
    bytes = new Uint8Array(await res.arrayBuffer());
  } else if (publicUrl.startsWith('/')) {
    // Bundled in the source repo's /public folder.
    const diskPath = path.join(source.repoPublicDir, publicUrl.replace(/^\//, ''));
    bytes = new Uint8Array(await readFile(diskPath));
  } else {
    throw new Error(`unrecognized public_url: ${publicUrl}`);
  }

  if (DRY_RUN) return `${TARGET.url}/storage/v1/object/public/${TARGET_GALLERY_BUCKET}/${targetPath}`;

  const { error: upErr } = await target.storage
    .from(TARGET_GALLERY_BUCKET)
    .upload(targetPath, bytes, {
      contentType: guessContentType(baseName),
      cacheControl: '3600',
      upsert: true,
    });
  if (upErr) throw new Error(`upload ${targetPath}: ${upErr.message}`);

  const { data } = target.storage.from(TARGET_GALLERY_BUCKET).getPublicUrl(targetPath);
  return { publicUrl: data.publicUrl, storagePath: targetPath };
}

async function targetHasRows(slug) {
  const t = await target.from('tributes').select('id', { count: 'exact', head: true }).eq('site', slug);
  const g = await target.from('gallery_images').select('id', { count: 'exact', head: true }).eq('site', slug);
  return (t.count || 0) + (g.count || 0) > 0;
}

// --- per-source migration ---------------------------------------------------

async function migrateSource(source) {
  console.log(`\n=== ${source.slug} ===`);
  const src = createClient(source.url, source.key, { auth: { persistSession: false } });

  if (!FORCE && (await targetHasRows(source.slug))) {
    console.log(`  target already has ${source.slug} rows — skipping (set FORCE=1 to re-run).`);
    return;
  }

  // --- tributes ---
  const tributes = await readAll(src, 'tributes');
  console.log(`  tributes: ${tributes.length}`);
  const tributeRows = tributes.map((t) => ({
    // user_id is dropped: those auth users don't exist in the shared project.
    name: t.name,
    email: t.email ?? null,
    message: t.message,
    photo_url: t.photo_url ?? null,
    tribute_photo_url: t.tribute_photo_url ?? null,
    is_anonymous: t.is_anonymous ?? false,
    created_at: t.created_at,
    site: source.slug,
  }));
  if (!DRY_RUN && tributeRows.length) {
    for (let i = 0; i < tributeRows.length; i += 500) {
      const chunk = tributeRows.slice(i, i + 500);
      const { error } = await target.from('tributes').insert(chunk);
      if (error) throw new Error(`insert tributes: ${error.message}`);
    }
  }

  // --- gallery images (+ storage) ---
  const gallery = await readAll(src, 'gallery_images');
  console.log(`  gallery_images: ${gallery.length}`);
  let copied = 0,
    external = 0,
    failed = 0;
  const galleryRows = [];
  for (const g of gallery) {
    try {
      const rehomed = await rehomeFile(source, g);
      const publicUrl = rehomed === null ? g.public_url : rehomed.publicUrl ?? rehomed;
      const storagePath =
        rehomed && rehomed.storagePath ? rehomed.storagePath : g.storage_path;
      galleryRows.push({
        storage_path: storagePath,
        public_url: publicUrl,
        alt_text: g.alt_text ?? null,
        caption: g.caption ?? null,
        display_order: g.display_order ?? 0,
        created_at: g.created_at,
        site: source.slug,
      });
      if (rehomed === null) external++;
      else copied++;
      if ((copied + external) % 50 === 0) console.log(`    ...${copied + external}/${gallery.length}`);
    } catch (e) {
      failed++;
      console.warn(`    ! ${g.id}: ${e.message}`);
    }
  }
  if (!DRY_RUN && galleryRows.length) {
    for (let i = 0; i < galleryRows.length; i += 500) {
      const chunk = galleryRows.slice(i, i + 500);
      const { error } = await target.from('gallery_images').insert(chunk);
      if (error) throw new Error(`insert gallery_images: ${error.message}`);
    }
  }
  console.log(`  files: ${copied} copied, ${external} external (kept), ${failed} failed`);
}

// --- main -------------------------------------------------------------------

async function main() {
  console.log(DRY_RUN ? '(DRY RUN — no writes)' : '(LIVE — writing to shared DB)');
  const sources = onlySlug ? SOURCES.filter((s) => s.slug === onlySlug) : SOURCES;
  if (sources.length === 0) {
    console.error(`No source matches "${onlySlug}". Known: ${SOURCES.map((s) => s.slug).join(', ')}`);
    process.exit(1);
  }
  for (const source of sources) {
    try {
      await migrateSource(source);
    } catch (e) {
      console.error(`  FAILED ${source.slug}: ${e.message}`);
    }
  }
  console.log('\nDone.');
}

main();
