# Third-party notices

The browser interface under `web/` redistributes the third-party code listed below. Each license file is an unmodified copy of the file in the upstream release named in its row. The project's own code is under the [MIT License](../LICENSE.txt).

## Relate WASM engine

`web/vendor/relate/` contains `@relate/relate-wasm` 1.4.0. `relate_bg.wasm` is byte-identical to the file in the npm release.

| File | Upstream source | SHA-256 |
|---|---|---|
| [`../vendor/relate/LICENSE`](../vendor/relate/LICENSE) (Apache License 2.0) | https://raw.githubusercontent.com/relatedb/relate/v1.4.0/LICENSE | `ac87d12e27d69f09130a7b4178e48e995ab131e4b476aa188e58ffac7ed7fab3` |
| [`../vendor/relate/THIRDPARTY-NOTICES.md`](../vendor/relate/THIRDPARTY-NOTICES.md) (Rust crates compiled into the WASM bundle) | https://raw.githubusercontent.com/relatedb/relate/v1.4.0/THIRDPARTY-NOTICES.md | `d81c94a78eeb4b2bba3052cb3740bdd2f234b377f8063ad4ae59816af1718172` |

The npm release does not include these two files, so they come from the v1.4.0 source tag. npm tarball: https://registry.npmjs.org/@relate/relate-wasm/-/relate-wasm-1.4.0.tgz, SHA-256 `38be912800e320b32b30b1a2add109a5c4a810760afb2e7d5b4ec84f3249f718`.

## Frontend bundle

`web/app-bundle/workbench.js` is built from `frontend/` and includes the production packages pinned in `frontend/package-lock.json`. Each license file was taken from the package's npm release tarball, whose integrity matches the lockfile.

| Package | Version | License | License file | Release tarball | Tarball SHA-256 | License file SHA-256 |
|---|---|---|---|---|---|---|
| lucide-react | 0.475.0 | ISC | [`lucide-react-0.475.0/LICENSE`](lucide-react-0.475.0/LICENSE) | https://registry.npmjs.org/lucide-react/-/lucide-react-0.475.0.tgz | `22c5cb01cbd67fb2686ed09ab31c179ba52dc7de280dedeb2ce32d686bcf2b77` | `1e7290b35280a048667bbf0ebabac1c7fd52a75300e8b2946ac165715997f2bc` |
| framer-motion | 12.43.0 | MIT | [`framer-motion-12.43.0/LICENSE.md`](framer-motion-12.43.0/LICENSE.md) | https://registry.npmjs.org/framer-motion/-/framer-motion-12.43.0.tgz | `9f73f985b055a5ce315e2e29f5bb3c1a120de45a6d57f5eeb3760a4c14de1976` | `5ff46083b88563822b0560dd6221ab89d2f74bc97a52d4c97a75020fd62c6f32` |
| motion-dom | 12.43.0 | MIT | [`motion-dom-12.43.0/LICENSE.md`](motion-dom-12.43.0/LICENSE.md) | https://registry.npmjs.org/motion-dom/-/motion-dom-12.43.0.tgz | `0e8228d2eeba62e6721e5c229b0d5bba5b5d19ecd8fb23c8c34f3b484c24d5f9` | `1bf0dc3f7727723e5a032ed12164a47cf92c05204cb1a3485f123c24e2833ed1` |
| motion-utils | 12.39.0 | MIT | [`motion-utils-12.39.0/LICENSE.md`](motion-utils-12.39.0/LICENSE.md) | https://registry.npmjs.org/motion-utils/-/motion-utils-12.39.0.tgz | `0dcce50b21953dd1e4c62f2b7dacc246e0b54e61f8d4f84ef2c58af2600a6af4` | `1bf0dc3f7727723e5a032ed12164a47cf92c05204cb1a3485f123c24e2833ed1` |
| react | 19.3.1 | MIT | [`react-19.3.1/LICENSE`](react-19.3.1/LICENSE) | https://registry.npmjs.org/react/-/react-19.3.1.tgz | `56936913918dcf1f7a6fe58784e79df54b18200a88655ce809cf5e9c4ef871aa` | `da6d3703ed11cbe42bd212c725957c98da23cbff1998c05fa4b3d976d1a58e93` |
| react-dom | 19.3.1 | MIT | [`react-dom-19.3.1/LICENSE`](react-dom-19.3.1/LICENSE) | https://registry.npmjs.org/react-dom/-/react-dom-19.3.1.tgz | `8b49975821eec6311e00d2b3f4b8337923253c876517388a33f9839c61ab262e` | `da6d3703ed11cbe42bd212c725957c98da23cbff1998c05fa4b3d976d1a58e93` |
| scheduler | 0.28.0 | MIT | [`scheduler-0.28.0/LICENSE`](scheduler-0.28.0/LICENSE) | https://registry.npmjs.org/scheduler/-/scheduler-0.28.0.tgz | `302995d590e3c0a11eeb40d1d0f299c1df1800135d599d85cdd5faeb614f32d6` | `da6d3703ed11cbe42bd212c725957c98da23cbff1998c05fa4b3d976d1a58e93` |

The lockfile also lists tslib 2.9.1 under 0BSD, which requires no notice.

## Other notices in this tree

- dagre and graphlib: [`../vendor/dagre/LICENSE`](../vendor/dagre/LICENSE)
- elkjs: [`../vendor/elk/LICENSE`](../vendor/elk/LICENSE)
- Geist fonts: [`../fonts/OFL-Geist.txt`](../fonts/OFL-Geist.txt) and [`../fonts/OFL-GeistMono.txt`](../fonts/OFL-GeistMono.txt)
- Icons: [`../assets/icons/icons-credits.json`](../assets/icons/icons-credits.json)
