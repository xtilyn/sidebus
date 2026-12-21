// PRIVACY.md and TERMS.md are bundled as text by the "rules" entry in wrangler.jsonc.
declare module "*.md" {
  const text: string;
  export default text;
}
