declare module 'node-unrar-js/esm/js/unrar.wasm?inline' {
  const base64: string;
  export default base64;
}

declare module 'node-unrar-js/esm/js/unrar.js' {
  interface UnrarModuleOptions {
    wasmBinary?: Uint8Array;
    instantiateWasm?: (imports: WebAssembly.Imports, receive: (instance: WebAssembly.Instance, module: WebAssembly.Module) => void) => WebAssembly.Exports;
    [key: string]: unknown;
  }
  const unrarFactory: (options: UnrarModuleOptions) => Promise<unknown>;
  export default unrarFactory;
}
