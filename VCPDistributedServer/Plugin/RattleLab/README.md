# RattleLab (experimental, Node 22)

Distributed synchronous stdio plugin. `echo '{"command":"Platform"}' | node plugin-main.cjs` reports the plugin host, not the chat device. `configured` is not a health check. No automatic downloads or remote fallback.

## Linux x64, trusted development only

Disabled by default. Only on a dedicated trusted test host, set `RATTLELAB_TRUSTED_SDK` to an absolute administrator-provisioned Rattle SDK directory containing `build/rattle` and the full `library/` tree including internal symlinks (tested with anthropics/rattle 3237c149). Requires AVX2, user namespaces, /usr/bin/{systemd-run,prlimit,bwrap}, active user systemd and cgroup limits. Do not enable on shared or untrusted agent endpoints: all callers of this tool can submit programs. Neither namespaces nor resource limits constitute a VM. No Docker permissions required.

Submit `{"source":"fn main()->u8 {55}"}` (UTF-8, 32 KiB max). Check `result.state`, not only `status`: `exited` with exitCode 55 is a result; `compile_error` carries stderr. Core plus optional built-in crates, unproved. Output limited to 16 KiB per stream. Codes 129–192 are treated as ambiguous runtime errors. Separate build/run scopes, no host network; no support for interactive programs. SDK integrity is the operator's responsibility.

### Built-in packages (Linux only)

```rust
// @rattle-dep labstats
fn main()->u8 { labstats::smooth(10,40,78) }
```

Expected 42. One directive per line in the initial blank/line-comment header. Optional exact pin: `// @rattle-dep labmath = 1.0.0`. Both bundled versions are 1.0.0. `labmath::twice(u8)->u16` doubles; `labstats::smooth(u8,u8,u8)->u8` floors (a+2b+c)/4 and pulls in labmath. Declare direct dependencies explicitly. Plugin pins one version and SHA-256 per crate. Preserve LF. Trusted immutable plugin directory required. No network, install scripts or incremental cache. Per-request /tmp/rattlelab-* cleaned in finally; abrupt host termination may leave files. 16 MiB per output file, not a total disk quota.

## Windows x64, optional Win04 fixture only

No dynamic source compilation on Windows. Status/Run/Verify require a separately provisioned trusted `lab.dll` matching the SHA-256 in win04.cjs. **No DLL or private test artifacts distributed.** Without it these commands return MISMATCH:lab.dll. Run/Verify additionally need trusted Python 3 x64 on PATH. Preserve Python file bytes. `{"command":"Run","fn":"pack","values":["1","2"]}` expects string `258`. No arbitrary DLL path accepted. Do not use a writable shared plugin directory.

Run `node --test tests/*.test.cjs` with SDK unset. No proof claims. Windows general codegen, artifact delivery and isolated native execution remain open.
