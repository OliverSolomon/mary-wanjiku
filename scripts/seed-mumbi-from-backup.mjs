// ============================================================================
// Seed mumbi's content into mary's shared Supabase project from an OFFLINE
// backup (the mumbi project is paused, so we can't read it live).
//
// Inputs (defaults point at the files in ~/Downloads):
//   BACKUP     — pg_dumpall cluster dump containing public.tributes +
//                public.gallery_images COPY blocks
//   STORAGE_DIR — folder holding the mumbi storage export; gallery files live
//                under <STORAGE_DIR>/yttvnzldiuozyxmxplcp/tribute-photos/
//
// PREREQUISITE: run consolidate-memorials.sql in mary's project first.
//
// RUN (from the mary-wanjiku repo root):
//   node scripts/seed-mumbi-from-backup.mjs
//   DRY_RUN=1 node scripts/seed-mumbi-from-backup.mjs   # parse + report only
//   FORCE=1   node scripts/seed-mumbi-from-backup.mjs   # seed even if mumbi rows exist
// ============================================================================

import { createClient } from '@supabase/supabase-js';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

const SLUG = 'mumbi';
const TARGET = {
  url: 'https://yqltkrtzbglehoabnrrn.supabase.co',
  key: 'sb_publishable_Z23O_Fe5ntEnyCQS_7NtCA_fSkwSxdn',
};
const TARGET_GALLERY_BUCKET = 'gallery-photos';

const BACKUP =
  process.env.BACKUP ||
  'C:/Users/Oliver/Downloads/db_cluster-22-12-2025@02-56-28.backup/db_cluster-22-12-2025@02-56-28.backup';
const STORAGE_DIR =
  process.env.STORAGE_DIR ||
  'C:/Users/Oliver/Downloads/yttvnzldiuozyxmxplcp.storage/yttvnzldiuozyxmxplcp';
const GALLERY_FILES_DIR = path.join(STORAGE_DIR, 'tribute-photos');

const DRY_RUN = process.env.DRY_RUN === '1';
const FORCE = process.env.FORCE === '1';

const target = createClient(TARGET.url, TARGET.key, { auth: { persistSession: false } });

// --- COPY-block parsing -----------------------------------------------------

// Un-escape a single field from Postgres COPY (text) format.
function unescape(field) {
  if (field === '\\N') return null;
  return field.replace(/\\(.)/g, (_, c) =>
    c === 'n' ? '\n' : c === 'r' ? '\r' : c === 't' ? '\t' : c === '\\' ? '\\' : c
  );
}

// Pull one `COPY <table> (cols...) FROM stdin;` .. `\.` block out of the dump
// and return an array of {col: value} row objects.
function parseCopyBlock(dump, table) {
  const lines = dump.split(/\r?\n/);
  const start = lines.findIndex((l) => l.startsWith(`COPY ${table} (`));
  if (start === -1) throw new Error(`COPY block for ${table} not found`);
  const header = lines[start].match(/\(([^)]+)\)/)[1];
  const cols = header.split(',').map((c) => c.trim());
  const rows = [];
  for (let i = start + 1; i < lines.length; i++) {
    if (lines[i] === '\\.') break;
    const fields = lines[i].split('\t').map(unescape);
    const row = {};
    cols.forEach((c, idx) => (row[c] = fields[idx]));
    rows.push(row);
  }
  return rows;
}

function guessContentType(name) {
  const ext = name.split('.').pop()?.toLowerCase();
  return { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif' }[ext] || 'application/octet-stream';
}

async function targetHasRows() {
  const t = await target.from('tributes').select('id', { count: 'exact', head: true }).eq('site', SLUG);
  const g = await target.from('gallery_images').select('id', { count: 'exact', head: true }).eq('site', SLUG);
  return (t.count || 0) + (g.count || 0) > 0;
}

// --- main -------------------------------------------------------------------

async function main() {
  console.log(DRY_RUN ? '(DRY RUN — no writes)' : '(LIVE — writing to shared DB)');
  const dump = await readFile(BACKUP, 'utf8');

  const tributes = parseCopyBlock(dump, 'public.tributes');
  const gallery = parseCopyBlock(dump, 'public.gallery_images');
  console.log(`Parsed: ${tributes.length} tributes, ${gallery.length} gallery rows`);

  if (!DRY_RUN && !FORCE && (await targetHasRows())) {
    console.log('Target already has mumbi rows — skipping (set FORCE=1 to re-run).');
    return;
  }

  // --- tributes ---
  const tributeRows = tributes.map((t) => ({
    // user_id dropped — those auth users don't exist in the shared project.
    name: t.name,
    email: t.email,
    message: t.message,
    photo_url: t.photo_url,
    tribute_photo_url: t.tribute_photo_url,
    is_anonymous: t.is_anonymous === 't',
    created_at: t.created_at,
    site: SLUG,
  }));
  if (!DRY_RUN && tributeRows.length) {
    const { error } = await target.from('tributes').insert(tributeRows);
    if (error) throw new Error(`insert tributes: ${error.message}`);
  }
  console.log(`  tributes: ${DRY_RUN ? 'would insert' : 'inserted'} ${tributeRows.length}`);

  // --- gallery (upload local file, then insert row with rewritten URL) ---
  let copied = 0, failed = 0;
  const galleryRows = [];
  for (const g of gallery) {
    const baseName = (g.storage_path || g.public_url).split('/').pop();
    const targetPath = `${SLUG}/${baseName}`;
    try {
      const bytes = new Uint8Array(await readFile(path.join(GALLERY_FILES_DIR, baseName)));
      let publicUrl = `${TARGET.url}/storage/v1/object/public/${TARGET_GALLERY_BUCKET}/${targetPath}`;
      if (!DRY_RUN) {
        const { error: upErr } = await target.storage
          .from(TARGET_GALLERY_BUCKET)
          .upload(targetPath, bytes, { contentType: guessContentType(baseName), cacheControl: '3600', upsert: true });
        if (upErr) throw new Error(upErr.message);
        publicUrl = target.storage.from(TARGET_GALLERY_BUCKET).getPublicUrl(targetPath).data.publicUrl;
      }
      galleryRows.push({
        storage_path: targetPath,
        public_url: publicUrl,
        alt_text: g.alt_text,
        caption: g.caption,
        display_order: g.display_order ? parseInt(g.display_order, 10) : 0,
        created_at: g.created_at,
        site: SLUG,
      });
      copied++;
    } catch (e) {
      failed++;
      console.warn(`    ! ${baseName}: ${e.message}`);
    }
  }
  if (!DRY_RUN && galleryRows.length) {
    const { error } = await target.from('gallery_images').insert(galleryRows);
    if (error) throw new Error(`insert gallery_images: ${error.message}`);
  }
  console.log(`  gallery: ${copied} files ${DRY_RUN ? 'resolved' : 'uploaded+inserted'}, ${failed} failed`);
  console.log('\nDone.');
}

main().catch((e) => {
  console.error('FAILED:', e.message);
  process.exit(1);
});
