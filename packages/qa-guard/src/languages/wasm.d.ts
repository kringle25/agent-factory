/** A grammar imported as a file (`with { type: "file" }`): Bun gives its path. */
declare module "*.wasm" {
  const path: string;
  export default path;
}
