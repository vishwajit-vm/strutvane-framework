# fix/detect-mime-isobmff-90: brand-aware `ftyp` detection (framework#90)

Worktree `packages/_work/fw-mime-90`, cut from `origin/main` 8bb3336. One patch changeset
(`.changeset/detect-mime-isobmff.md`), **not versioned** (targets framework 0.6.0 with #91).

## Done
- `src/storage/isobmff.ts` (new): `isFtyp`, `readFtypBrands` (size 0, size 1 / 64-bit, minimum
  16-byte box, brands read only inside the box and the head, at most 64 compatible brands, never
  throws), `ftypMime` (specific major brand decides; generic HEIF `mif1`/`msf1` refined by a
  compatible codec brand; unknown major → compatible brands, image brands first; nothing known →
  `undefined`).
- `src/storage/mime.ts`: `detectMime` uses it; malformed or unknown `ftyp` →
  `application/octet-stream` (was always `video/mp4`).
- `test/storage/isobmff.test.ts`: one fixture per brand family (HEIC, HEIF, AVIF, MP4, M4A, QuickTime,
  3GP, 3G2), fallback order, malformed/truncated boxes, 64-bit and size-0 boxes, box boundary,
  brand cap; fast-check fuzz with a proxy that throws on any read past the head.

## Verification (local, lane c)
- biome (changed areas), `tsc --noEmit` (root) and `tsc --noEmit -p test/database/orm`: clean.
- `vitest run test/storage` ×3: 128/128 in two runs; one run had 1 failure in
  `local-sidecar.test.ts` ("overwriting a public file"), a Windows file-rename timing test that sets
  `contentType` explicitly and never calls `detectMime` (unrelated). A 300,000-run property search
  found no counterexample for the bounded-size property.
- Full evidence: GitHub CI (decision #151).

## Follow-ups (not in this PR)
- `@strutvane/media-library`: drop the "`ftyp` only through an exact `video/mp4` rule" guard
  (RFC-0033 §5.2, gap 11) once it moves to the framework release that ships this.
- `@strutvane/files` and app allow-lists that named `video/mp4` for QuickTime / 3GP / M4A files
  need the new types (changeset says so).
- Hub RFC-0033 §11 gap 11 can be marked fixed by framework#90 after release.
