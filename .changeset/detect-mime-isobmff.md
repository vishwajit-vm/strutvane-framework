---
"@strutvane/framework": patch
---

`detectMime` tells ISO-BMFF files apart by their `ftyp` brands (framework#90). HEIC/HEIF photos (`heic`, `heix`, `heim`, `heis`, `hevc`, …) are `image/heic`, generic HEIF (`mif1`, `msf1`) is `image/heif` unless a compatible brand names the codec, AVIF (`avif`, `avis`) is `image/avif`, MP4 brands (`isom`, `iso2`–`iso9`, `mp41`, `mp42`, `avc1`, `M4V `, `dash`, …) stay `video/mp4`, `M4A `/`M4B ` are `audio/mp4`, `3gp*` / `3g2*` are `video/3gpp` / `video/3gpp2`, and `qt  ` is `video/quicktime`. A box whose major brand is unknown is decided by its compatible brands, image brands first; one with no known brand, or a malformed or truncated box, is `application/octet-stream` instead of a guess. The parser reads only the bytes it is given and caps the compatible brands it reads at 64.

**Behaviour change:** phone photos no longer match `video/*` or `video/mp4` upload rules (they match `image/*`), and an `ftyp` file with an unknown brand no longer matches video rules at all. HEIC/HEIF files are served as downloads (not in the inline list), as every unknown image type already was; AVIF is served inline. QuickTime, 3GP and M4A files now get their own types instead of `video/mp4`: an allow-list that named only `video/mp4` for them needs `video/quicktime`, `video/3gpp` or `audio/mp4` added (or `video/*` / `audio/*`).
