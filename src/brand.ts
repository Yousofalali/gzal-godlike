/**
 * GZL — central brand surface.
 *
 * Single source of truth for the product's user-facing identity. Flipping the
 * display name here updates every banner/help/status surface that imports it.
 *
 * NOTE: this changes only the DISPLAYED brand. The bin/command name, the
 * `GZAL_*` environment-variable namespace, config keys, import paths, and
 * internal identifiers are deliberately left untouched — renaming those would
 * break every existing user config and the module graph. Both `gzl` and `gzal`
 * launch the same binary (see package.json#bin).
 */

/** Short product name, lowercase, as shown in prompts and compact UI. */
export const BRAND = 'gzl';

/** Full product name as shown in banners/help headers. */
export const BRAND_FULL = 'GZL';

/** Owning lab / vendor line. */
export const BRAND_VENDOR = 'Steadywrk Labs';

/** Tagline shown under the banner. */
export const BRAND_TAGLINE = 'Sovereign autonomous coding agent';

/** One-line identity: "GZL by Steadywrk Labs". */
export const BRAND_LINE = `${BRAND_FULL} by ${BRAND_VENDOR}`;

/** Gazelle hieroglyph mark (Reem motif). */
export const BRAND_MARK = '𓃰';
