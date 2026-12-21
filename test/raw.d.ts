// Vite's ?raw imports, used to load repository files such as scripts/seed-demo.sql and migrations in tests.
declare module "*?raw" {
  const text: string;
  export default text;
}
