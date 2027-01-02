# Changelog

## [0.128.0](https://github.com/LodyAI/Lody/compare/lody-mobile-v0.127.0...lody-mobile-v0.128.0) (2027-01-02)


### Chores

* **lody-mobile:** Synchronize lody-clients versions

## [0.127.0](https://github.com/LodyAI/Lody/compare/lody-mobile-v0.126.1...lody-mobile-v0.127.0) (2026-12-31)


### Chores

* **lody-mobile:** Synchronize lody-clients versions

## [0.126.1](https://github.com/LodyAI/Lody/compare/lody-mobile-v0.126.0...lody-mobile-v0.126.1) (2026-12-28)


### Chores

* **lody-mobile:** Synchronize lody-clients versions

## [0.126.0](https://github.com/LodyAI/Lody/compare/lody-mobile-v0.125.1...lody-mobile-v0.126.0) (2026-12-28)


### Bug Fixes

* **e2ee:** honor queue withdrawals and preserve sessions across engine switches ([#5334](https://github.com/LodyAI/Lody/issues/5334)) ([ae565d1](https://github.com/LodyAI/Lody/commit/ae565d19c76e894bd9a2920b30c2109e783fbd72))
* **mobile:** fix descender clipping, CJK labels, and iOS widget numerals ([#5361](https://github.com/LodyAI/Lody/issues/5361)) ([1d243b5](https://github.com/LodyAI/Lody/commit/1d243b51597c3485eb283a002bd11d5fc2f16443))

## [0.125.1](https://github.com/LodyAI/Lody/compare/lody-mobile-v0.125.0...lody-mobile-v0.125.1) (2026-12-25)


### Chores

* **lody-mobile:** Synchronize lody-clients versions

## [0.125.0](https://github.com/LodyAI/Lody/compare/lody-mobile-v0.124.0...lody-mobile-v0.125.0) (2026-12-25)


### Features

* project coordinator mode, observability, and connector triggers ([#2645](https://github.com/LodyAI/Lody/issues/2645)) ([73c269c](https://github.com/LodyAI/Lody/commit/73c269c174b2334e2c30d65c0166ecfb56faf1fd))


### Bug Fixes

* **e2ee:** finish partial restores and delete a removed device's keys ([#5112](https://github.com/LodyAI/Lody/issues/5112)) ([83cb9da](https://github.com/LodyAI/Lody/commit/83cb9da2c08ee09c2f5795b7ba0d5be7f8882e20))


### Documentation

* align documentation with current code and remove stale content ([#4900](https://github.com/LodyAI/Lody/issues/4900)) ([5279ba3](https://github.com/LodyAI/Lody/commit/5279ba34ee2a7d03dc7f27f9a566db7837084a3d))

## [0.124.0](https://github.com/LodyAI/Lody/compare/lody-mobile-v0.123.0...lody-mobile-v0.124.0) (2026-12-22)


### Features

* **i18n:** localize ui primitive defaults and desktop main-process text ([#4859](https://github.com/LodyAI/Lody/issues/4859)) ([1109873](https://github.com/LodyAI/Lody/commit/1109873df8b65932b559275f859137d2aaa04409))
* let Streams grants, not build flags, enable route selection ([#4863](https://github.com/LodyAI/Lody/issues/4863)) ([26c4dcb](https://github.com/LodyAI/Lody/commit/26c4dcbb9145c1d58ab991efd83994727b6ac41d))

## [0.123.0](https://github.com/LodyAI/Lody/compare/lody-mobile-v0.122.0...lody-mobile-v0.123.0) (2026-12-20)


### Features

* add opt-in Streams routing across Lody clients and native builds ([#4771](https://github.com/LodyAI/Lody/issues/4771)) ([e05b930](https://github.com/LodyAI/Lody/commit/e05b9305143c5e489651bead73b85e45d6947e9d))
* **components:** adopt TanStack Query v5 for Machine RPCs and refactor Sorbet harness ([#4686](https://github.com/LodyAI/Lody/issues/4686)) ([f60be86](https://github.com/LodyAI/Lody/commit/f60be864ca44bb7299094251b3dc9f7fb1fabd97))


### Bug Fixes

* **mobile:** resolve shared worker imports in Capacitor Vite build ([#4791](https://github.com/LodyAI/Lody/issues/4791)) ([e8401da](https://github.com/LodyAI/Lody/commit/e8401daa9f55625a2e1ff3ca72ef163c5d7fbcd7))


### Performance

* **ci:** accelerate E2EE/Roost suites, static checks, ARM64 runners, and merge queue ([#4716](https://github.com/LodyAI/Lody/issues/4716)) ([c719411](https://github.com/LodyAI/Lody/commit/c71941159cc1e3a9f0fc57fbb6298b19f3bb16f0))

## [0.122.0](https://github.com/LodyAI/Lody/compare/lody-mobile-v0.121.0...lody-mobile-v0.122.0) (2026-12-15)


### Features

* **views:** extract pure @lody/views package and render live views in site-docs ([#4400](https://github.com/LodyAI/Lody/issues/4400)) ([6e56b65](https://github.com/LodyAI/Lody/commit/6e56b6597f3f18c4540df2f4ae8803f06cebc860))


### Documentation

* recommend the official installer over npx for machine installs ([#4171](https://github.com/LodyAI/Lody/issues/4171)) ([3996a74](https://github.com/LodyAI/Lody/commit/3996a74e2d05ac295f41ff3df2d870092f8a6aa3))

## [0.121.0](https://github.com/LodyAI/Lody/compare/lody-mobile-v0.120.0...lody-mobile-v0.121.0) (2026-12-12)


### Features

* **e2ee:** [risk:high] name devices from encrypted workspace notes ([#4124](https://github.com/LodyAI/Lody/issues/4124)) ([2fc9f2a](https://github.com/LodyAI/Lody/commit/2fc9f2af660abe38c4deb33b651463913bf51eab))
* **e2ee:** [risk:medium] manage encryption in Settings instead of a separate console ([#4125](https://github.com/LodyAI/Lody/issues/4125)) ([c5c4336](https://github.com/LodyAI/Lody/commit/c5c4336f6bfef24ff8cf7d2b4b937bf2093b8b87))


### Bug Fixes

* **e2ee:** [risk:medium] recovery follow-up for web and desktop ([#4132](https://github.com/LodyAI/Lody/issues/4132)) ([bbbbdd0](https://github.com/LodyAI/Lody/commit/bbbbdd0b94f085d12be97216dfc98a7bbedca23a))
* **e2ee:** show key replacement progress and clarify encryption settings ([#4116](https://github.com/LodyAI/Lody/issues/4116)) ([6c72966](https://github.com/LodyAI/Lody/commit/6c72966cb4ed34d4ede34d972ccd2930be34915f))

## [0.120.0](https://github.com/LodyAI/Lody/compare/lody-mobile-v0.119.0...lody-mobile-v0.120.0) (2026-12-09)


### Features

* **e2ee:** account pairing approval v2 — 2-element rows, history-only joins (5C part 1) ([#3886](https://github.com/LodyAI/Lody/issues/3886)) ([0282710](https://github.com/LodyAI/Lody/commit/0282710a0a1735a7d757e76006896c63bcb1e14c))
* **e2ee:** checkpoint joins in core (5B) ([#3891](https://github.com/LodyAI/Lody/issues/3891)) ([aac6c01](https://github.com/LodyAI/Lody/commit/aac6c01897d6e1bf43fc8b53f5a2224101239139))
* **e2ee:** credential bindings to P-384 v2; recovery identity without Ed25519 signer (4G) ([#3894](https://github.com/LodyAI/Lody/issues/3894)) ([3e6d788](https://github.com/LodyAI/Lody/commit/3e6d788ac1ba94a8ffb3c8b723b9f6819c76595f))
* **e2ee:** epoch-env/v3, report/staging v2 and tag 12 revoke-and-rotate (4C) ([#3864](https://github.com/LodyAI/Lody/issues/3864)) ([e1a9025](https://github.com/LodyAI/Lody/commit/e1a902556562a7148ef0de4783699cd2f311c597))
* **e2ee:** execution intents v2 and schedule declarations (4D, formats-v1 §14) ([#3853](https://github.com/LodyAI/Lody/issues/3853)) ([3ef17c9](https://github.com/LodyAI/Lody/commit/3ef17c99dee75c1891079fce83d355c06dabaf5c))
* **e2ee:** ledger v2 core and phase 3 client flows ([#3801](https://github.com/LodyAI/Lody/issues/3801), [#3802](https://github.com/LodyAI/Lody/issues/3802)) ([8fe41cf](https://github.com/LodyAI/Lody/commit/8fe41cf1abc1178c5e4a4b84372dbfc2edc327e9))
* **e2ee:** machine pairing v2 (formats-v1 §15–16): objects and wiring ([#3836](https://github.com/LodyAI/Lody/issues/3836)) ([6275ec0](https://github.com/LodyAI/Lody/commit/6275ec0c096e60a988503d760d37a112a01f51ab))
* **e2ee:** post-quantum signature primitives and custody formats ([#3792](https://github.com/LodyAI/Lody/issues/3792), [#3797](https://github.com/LodyAI/Lody/issues/3797)) ([9604ba0](https://github.com/LodyAI/Lody/commit/9604ba0bb6ec505314abd8113913e1dd0a2d49e4))
* **e2ee:** remove X-Wing JS fallback and fail closed without WebAssembly (F1) ([#3794](https://github.com/LodyAI/Lody/issues/3794)) ([884c2ff](https://github.com/LodyAI/Lody/commit/884c2fff5edaa3dda39c3ad1225a5bb32d1d7303))
* **e2ee:** switch member invitations and account pairing to checkpoint joins (5C-2) ([#3928](https://github.com/LodyAI/Lody/issues/3928)) ([8fdb284](https://github.com/LodyAI/Lody/commit/8fdb2841018dfe1c2e5a9092ec38ab447df8ad48))
* **e2ee:** wire snapshotRoutes and LedgerJoinSource across client-e2ee, Electron, and mobile (5C-1) ([#3914](https://github.com/LodyAI/Lody/issues/3914)) ([749b575](https://github.com/LodyAI/Lody/commit/749b5750c264d7a89eff5067fd818d78bd441dcd))
* plugin distribution, proposal review and mobile surfaces (4/4) ([#3276](https://github.com/LodyAI/Lody/issues/3276)) ([39228a4](https://github.com/LodyAI/Lody/commit/39228a417d0758e6aea7b0a91053558ca03a09de))


### Bug Fixes

* **e2ee:** keep later halts, read the halt alone on send, and name upgrade-required ([#3843](https://github.com/LodyAI/Lody/issues/3843)) ([d23d8ab](https://github.com/LodyAI/Lody/commit/d23d8abc8a4c12e146c04d74e313fb94de1d4010))
* **mobile,ci:** stabilize iOS startup smoke and parallelize simulator/emulator boot ([#3956](https://github.com/LodyAI/Lody/issues/3956)) ([60a5754](https://github.com/LodyAI/Lody/commit/60a5754f35e08b6ca2b88ec64ee8b83deb006a21))
* **mobile:** keep touch queue menu in landscape and integrate quote selection menu ([#4020](https://github.com/LodyAI/Lody/issues/4020)) ([3e2fb06](https://github.com/LodyAI/Lody/commit/3e2fb061c3d1310c79afd8576852f7afa2ae2311))
* **mobile:** link entry stylesheet so StyleX never falls back to a lazy chunk ([#3939](https://github.com/LodyAI/Lody/issues/3939)) ([ed4c453](https://github.com/LodyAI/Lody/commit/ed4c45326599557a188d167007c2daeaa7f1a596))
* **mobile:** prefer Google Maven Central mirror in Android Gradle ([#3858](https://github.com/LodyAI/Lody/issues/3858)) ([131db31](https://github.com/LodyAI/Lody/commit/131db314fbfa461f0d125a081147a69762178620))


### Refactors

* **e2ee:** deviceId device identity, single P-384 device verifier, checkpoint→tip rename (4A) ([#3844](https://github.com/LodyAI/Lody/issues/3844)) ([2c61731](https://github.com/LodyAI/Lody/commit/2c617316391dae1507e296edfad27d3c12b858b4))
* **e2ee:** simplify account pairing for high availability and remove persistent upgrade-halt poison pills ([#3949](https://github.com/LodyAI/Lody/issues/3949)) ([8047105](https://github.com/LodyAI/Lody/commit/8047105796a425a0bee2fbee5b89f2fafb7a7ecb))


### Documentation

* prune obsolete and redundant repository documentation ([#3917](https://github.com/LodyAI/Lody/issues/3917)) ([b39dd4e](https://github.com/LodyAI/Lody/commit/b39dd4e4644ba64b9742e9783a1d5a94d401fa68))

## [0.119.0](https://github.com/LodyAI/Lody/compare/lody-mobile-v0.118.1...lody-mobile-v0.119.0) (2026-12-02)


### Features

* **antigravity:** revert [#3580](https://github.com/LodyAI/Lody/issues/3580) to restore subscription quota querying and display ([#3633](https://github.com/LodyAI/Lody/issues/3633)) ([771e56e](https://github.com/LodyAI/Lody/commit/771e56efe3a78326994bb00bf4bae83d0c17272f))
* release 0.119.0 ([55b8171](https://github.com/LodyAI/Lody/commit/55b81718f34dfda7a4b0271fd97ceffebe69eafd))


### Bug Fixes

* **e2ee:** harden remote machine pairing endpoints and CLI paired-workspace flow ([#3637](https://github.com/LodyAI/Lody/issues/3637)) ([cecaf5e](https://github.com/LodyAI/Lody/commit/cecaf5e3e28c4e101555ee9476cfcd49de9aa3c5))

## [0.118.1](https://github.com/LodyAI/Lody/compare/lody-mobile-v0.118.0...lody-mobile-v0.118.1) (2026-11-30)


### Chores

* **lody-mobile:** Synchronize lody-clients versions

## [0.118.0](https://github.com/LodyAI/Lody/compare/lody-mobile-v0.117.1...lody-mobile-v0.118.0) (2026-11-30)


### Bug Fixes

* **ci:** build active simulator arch and extend simctl install timeout ([#3544](https://github.com/LodyAI/Lody/issues/3544)) ([970661c](https://github.com/LodyAI/Lody/commit/970661cca165e7982d029f998bdfdedb83ddf7f4))
* **ci:** repair mobile startup checks for Nightly ([#3530](https://github.com/LodyAI/Lody/issues/3530)) ([141fff2](https://github.com/LodyAI/Lody/commit/141fff2af2a5c400372563c63872aeb72305bbb8))
* **ci:** separate iOS simulator launch and readiness deadlines ([#3539](https://github.com/LodyAI/Lody/issues/3539)) ([bddd59b](https://github.com/LodyAI/Lody/commit/bddd59b3f2e8f8725a29c770e8eb861258f9e252))
* **mobile:** avoid Date comparison in iOS widget snapshots ([#3579](https://github.com/LodyAI/Lody/issues/3579)) ([85c66d3](https://github.com/LodyAI/Lody/commit/85c66d34d0658449d928553096ef88218ff1cb20))


### Performance

* **ci:** offload mobile smoke web builds from xcode-27 to ubuntu-24.04 ([#3552](https://github.com/LodyAI/Lody/issues/3552)) ([1e57a3c](https://github.com/LodyAI/Lody/commit/1e57a3c2dc54472133807cc64dba495666759857))

## [0.117.1](https://github.com/LodyAI/Lody/compare/lody-mobile-v0.117.0...lody-mobile-v0.117.1) (2026-11-28)


### Bug Fixes

* backport Capacitor session startup repair to stable ([#3521](https://github.com/LodyAI/Lody/issues/3521)) ([aadcb8b](https://github.com/LodyAI/Lody/commit/aadcb8ba7caf1bbff69b8fe6b26591537c2233ad))

## [0.117.0](https://github.com/LodyAI/Lody/compare/lody-mobile-v0.116.1...lody-mobile-v0.117.0) (2026-11-27)


### Features

* **i18n:** add Traditional Chinese, Japanese, Korean, Spanish, French, and Russian localization ([#3392](https://github.com/LodyAI/Lody/issues/3392)) ([8ed7d10](https://github.com/LodyAI/Lody/commit/8ed7d10899b832fc2931db5bebfe8d86d34dd8b8))
* **privacy:** minimize telemetry uploads, add regional cookie banner, and unify usage sharing switch ([#3354](https://github.com/LodyAI/Lody/issues/3354)) ([9c7d50a](https://github.com/LodyAI/Lody/commit/9c7d50ac8a21ccc8c0e1bff2d7f97fb4b88e70d2))


### Bug Fixes

* **i18n:** clarify E2EE pairing, recovery, and security copy ([#3372](https://github.com/LodyAI/Lody/issues/3372)) ([0d3f0fa](https://github.com/LodyAI/Lody/commit/0d3f0fa9c9bdf4004a8602e658a416e1ca20abc0))
* **mobile:** disable crossDomainClient on native and prune expired Capacitor tokens ([#3371](https://github.com/LodyAI/Lody/issues/3371)) ([d5e779d](https://github.com/LodyAI/Lody/commit/d5e779dbd50e63ba3023cc3695edd95594abd48e))


### Performance

* **release:** [risk:high] move Android release builds to ubuntu-latest and trim mobile Vite build overhead ([#3457](https://github.com/LodyAI/Lody/issues/3457)) ([bb144ef](https://github.com/LodyAI/Lody/commit/bb144ef081a52ac7bf592cbb7ea035c3a45222ea))

## [0.116.1](https://github.com/LodyAI/Lody/compare/lody-mobile-v0.116.0...lody-mobile-v0.116.1) (2026-11-25)


### Chores

* **lody-mobile:** Synchronize lody-clients versions

## [0.116.0](https://github.com/LodyAI/Lody/compare/lody-mobile-v0.115.1...lody-mobile-v0.116.0) (2026-11-24)


### Features

* **memory:** uninstall EverMe from the memory settings ([#3261](https://github.com/LodyAI/Lody/issues/3261)) ([7eeeba2](https://github.com/LodyAI/Lody/commit/7eeeba2af2212d71971d310860b1f7e41aff65c6))
* synchronize agent session archives ([#2281](https://github.com/LodyAI/Lody/issues/2281)) ([a8c4420](https://github.com/LodyAI/Lody/commit/a8c4420732531e73ff87332ef8bf99f51e7c5b12))


### Bug Fixes

* **components:** inset side drawers with paddingBottom to prevent Android keyboard flash ([#3258](https://github.com/LodyAI/Lody/issues/3258)) ([51a2008](https://github.com/LodyAI/Lody/commit/51a2008172b188207db1a64488ec547431bbf133))
* **mobile:** route Android back gesture through layered mobile back transitions ([#3243](https://github.com/LodyAI/Lody/issues/3243)) ([130f2a9](https://github.com/LodyAI/Lody/commit/130f2a9afefb693f5947393709f91a06bed4862c))

## [0.115.1](https://github.com/LodyAI/Lody/compare/lody-mobile-v0.115.0...lody-mobile-v0.115.1) (2026-11-23)


### Bug Fixes

* **mobile:** document the public StyleX export required by stable builds ([#3256](https://github.com/LodyAI/Lody/issues/3256)) ([831ffd3](https://github.com/LodyAI/Lody/commit/831ffd3de044824fa457fadb9970ae69cadbcaad))
* **mobile:** keep StyleX theme scale resolvable in Stable builds ([ca3aa58](https://github.com/LodyAI/Lody/commit/ca3aa58f380d1c53fe929a8cf25634364f9ac725))


### Documentation

* **mobile:** add Stable 0.115.1 changelog entry ([5b890ee](https://github.com/LodyAI/Lody/commit/5b890eef217ffb1bcd254d442501241f3d744039))

## [0.115.0](https://github.com/LodyAI/Lody/compare/lody-mobile-v0.114.1...lody-mobile-v0.115.0) (2026-11-23)


### Features

* [risk:high] enable E2EE push, live activity and inbox clients ([#3224](https://github.com/LodyAI/Lody/issues/3224)) ([4477241](https://github.com/LodyAI/Lody/commit/4477241aaa8eddc1fed2bacf736793aad8f08a54))
* **e2ee:** [risk:high] support portable remote CLI pairing ([#3220](https://github.com/LodyAI/Lody/issues/3220)) ([a2d065f](https://github.com/LodyAI/Lody/commit/a2d065f20057232fe36707d7bcf6497e82e9509e))


### Bug Fixes

* [risk:medium] address E2EE GA setup and disclosure gaps ([#3207](https://github.com/LodyAI/Lody/issues/3207)) ([59c9bd7](https://github.com/LodyAI/Lody/commit/59c9bd752df17ff79ae8e559d82143199ddc2c7e))
* **e2ee:** gate account recovery entry to encrypted workspaces and align layout ([#3232](https://github.com/LodyAI/Lody/issues/3232)) ([3916e9d](https://github.com/LodyAI/Lody/commit/3916e9d6384089c4031b6ea2841554cf924c188d))

## [0.114.1](https://github.com/LodyAI/Lody/compare/lody-mobile-v0.114.0...lody-mobile-v0.114.1) (2026-11-23)


### Bug Fixes

* validate macOS packaging before merge ([#3210](https://github.com/LodyAI/Lody/issues/3210)) ([42ff871](https://github.com/LodyAI/Lody/commit/42ff871f837b05abcd92be1d99308e0d8c2ae7f9))

## [0.114.0](https://github.com/LodyAI/Lody/compare/efd385764538ae7d447f30a021737cbf22712a35...lody-mobile-v0.114.0) (2026-11-23)

### Features

- **components:** make text unselectable by default outside reading surfaces ([#3076](https://github.com/LodyAI/Lody/issues/3076)) ([acda568](https://github.com/LodyAI/Lody/commit/acda5687460232f0e3b300bf043be604874f5291))
- migrate Capacitor client and shared E2EE composition ([#3029](https://github.com/LodyAI/Lody/issues/3029)) ([fc07d94](https://github.com/LodyAI/Lody/commit/fc07d94e504c0b7d1b1cc835dee64e913baeba84))

### Bug Fixes

- [risk:high] repair recovery UI and E2EE RPC boundaries ([#3163](https://github.com/LodyAI/Lody/issues/3163)) ([611c776](https://github.com/LodyAI/Lody/commit/611c776bf1406284254170e402663e5c98a70b7b))
- **mobile:** contain E2EE metadata and native resources [risk:high] ([#3162](https://github.com/LodyAI/Lody/issues/3162)) ([507f76b](https://github.com/LodyAI/Lody/commit/507f76b2364047fb02de677d4d807e9b64a7b112))
- **mobile:** wait for i18n before the first render ([#3107](https://github.com/LodyAI/Lody/issues/3107)) ([8297dd6](https://github.com/LodyAI/Lody/commit/8297dd65647586e122b3d2247b3884cefa016c93))

## [0.112.0](https://github.com/loro-dev/lody/compare/lody-mobile-v0.111.1...lody-mobile-v0.112.0) (2026-11-12)

### Features

- **e2ee:** expose mobile iroh path and daily route diagnostics [risk:high] ([#4324](https://github.com/loro-dev/lody/issues/4324)) ([9e3e459](https://github.com/loro-dev/lody/commit/9e3e4592cc26fb497de8b75a85b5ed6f7ee898b0))
- **e2ee:** join a team from web and mobile through the portable runtime ([#4278](https://github.com/loro-dev/lody/issues/4278)) ([5acc617](https://github.com/loro-dev/lody/commit/5acc617d522df3081a829ae22f1cd63a551bd7dc))
- **e2ee:** serve the console recovery section on mobile over the shared engine [risk:high] ([#4291](https://github.com/loro-dev/lody/issues/4291)) ([21557fd](https://github.com/loro-dev/lody/commit/21557fd1bf50735eeb20172b9ee0c7ffd57fa210))
- **e2ee:** serve the encryption console's Recovery tab on Web behind personal-computer consent [risk:high] ([#4295](https://github.com/loro-dev/lody/issues/4295)) ([09b693f](https://github.com/loro-dev/lody/commit/09b693f897dbf0a00745b1855d00d936a7d6086c))
- **e2ee:** share the per-workspace recovery engine ([#4274](https://github.com/loro-dev/lody/issues/4274)) ([131d324](https://github.com/loro-dev/lody/commit/131d3244897a63f482093b478a95c765465850de))
- **mobile:** route encrypted RPC over the native iroh plugin [risk:high] ([#4290](https://github.com/loro-dev/lody/issues/4290)) ([8227355](https://github.com/loro-dev/lody/commit/8227355ba43f8451f0dd79de2ffa534c0288b1d7))
- **mobile:** show account recovery in the encryption console's Recovery tab ([#4275](https://github.com/loro-dev/lody/issues/4275)) ([b49fd7e](https://github.com/loro-dev/lody/commit/b49fd7ed0f4a1f0e230ab612e19824facad2ac85))
- publish and install standalone daemon releases [risk:high] ([1caa696](https://github.com/loro-dev/lody/commit/1caa69697c063e953072544ecd13022d7ada9b15))
- release 0.112.0 ([#4330](https://github.com/loro-dev/lody/issues/4330)) ([0e229fe](https://github.com/loro-dev/lody/commit/0e229fea42e427a544c59565a1804d36bf81854e))

### Bug Fixes

- **e2ee:** find a saved device pairing when the pairing page opens before login resolves [risk:high] ([#4302](https://github.com/loro-dev/lody/issues/4302)) ([4fdd999](https://github.com/loro-dev/lody/commit/4fdd9992e0dfb293c3ca1dd271df6fb977b114f7))
- **e2ee:** find a saved team join when the join link opens before login resolves [risk:high] ([#4301](https://github.com/loro-dev/lody/issues/4301)) ([4671dc0](https://github.com/loro-dev/lody/commit/4671dc038376827eee8d6ad7d772661dc5196f27))
- **e2ee:** show a completed team join after reload and let a rejected join apply again [risk:high] ([#4297](https://github.com/loro-dev/lody/issues/4297)) ([1ece577](https://github.com/loro-dev/lody/commit/1ece5774494e4a4776f4e5ec301900a97064282b))

## [0.111.1](https://github.com/loro-dev/lody/compare/lody-mobile-v0.111.0...lody-mobile-v0.111.1) (2026-11-10)

### Features

- open recovery in web client with lody.ai RP [risk:high] ([#4255](https://github.com/loro-dev/lody/issues/4255)) ([e9b5c70](https://github.com/loro-dev/lody/commit/e9b5c7054e4b8105c997e04a553b33a0a351566f))

### Bug Fixes

- release 2026-1110 (2) ([4ee39d3](https://github.com/loro-dev/lody/commit/4ee39d3e100255f502824335ecb59ad734c293ff))

## [0.111.0](https://github.com/loro-dev/lody/compare/lody-mobile-v0.110.1...lody-mobile-v0.111.0) (2026-11-10)

### Features

- add dormant iPhone vault passkey bridge [risk:high] ([#4236](https://github.com/loro-dev/lody/issues/4236)) ([767365f](https://github.com/loro-dev/lody/commit/767365fa79d337a54da1b624b5a73edfec90ad12))
- adopt account-bound ledger identity with private integration [risk:high] ([#4231](https://github.com/loro-dev/lody/issues/4231)) ([fe3f0fb](https://github.com/loro-dev/lody/commit/fe3f0fb5a1e52ca3dfb74e8a1577c06537ac2cc1))
- **mobile:** add gated recovery settings [risk:high] ([#4242](https://github.com/loro-dev/lody/issues/4242)) ([1d1652a](https://github.com/loro-dev/lody/commit/1d1652a2e92154f81fc6f1c25dd057d292928453))
- release 2026-1110 ([#4259](https://github.com/loro-dev/lody/issues/4259)) ([6ddeacc](https://github.com/loro-dev/lody/commit/6ddeacc26837a5978b4469cd883e05c182c8718d))

### Bug Fixes

- restore original push identities [risk:high] ([#4251](https://github.com/loro-dev/lody/issues/4251)) ([999a671](https://github.com/loro-dev/lody/commit/999a6718683a785632342c86236ca6bab4af30fc))
- set mobile Vite build heap budget [risk:medium] ([#4247](https://github.com/loro-dev/lody/issues/4247)) ([d3e3c36](https://github.com/loro-dev/lody/commit/d3e3c367e47104626d94091efee94c8ddc223ab3))

## [0.110.1](https://github.com/loro-dev/lody/compare/lody-mobile-v0.110.0...lody-mobile-v0.110.1) (2026-11-06)

### Bug Fixes

- **mobile:** require Firebase config in Android publishers [risk:high] ([#4218](https://github.com/loro-dev/lody/issues/4218)) ([8ae401f](https://github.com/loro-dev/lody/commit/8ae401f4ac29fc3d8cde127d943203b4bdb51503))
- release 20261106 ([#4226](https://github.com/loro-dev/lody/issues/4226)) ([63b64ce](https://github.com/loro-dev/lody/commit/63b64ce9b21aa7966d61821e31d78ec1e4c2141c))

## [0.110.0](https://github.com/loro-dev/lody/compare/lody-mobile-v0.109.0...lody-mobile-v0.110.0) (2026-11-05)

### Features

- migrate native and Web push with a one-week compatibility window [risk:high] ([#3795](https://github.com/loro-dev/lody/issues/3795)) ([4bf909e](https://github.com/loro-dev/lody/commit/4bf909ea05801416ce01015c5802399b362aa4ef))
- **mobile:** create encrypted workspaces and approve desktop joins [risk:high] ([#4137](https://github.com/loro-dev/lody/issues/4137)) ([ad9f9fd](https://github.com/loro-dev/lody/commit/ad9f9fd93bd59bbe58a587d23475e92ef12c4ff4))
- **mobile:** open approved encrypted workspaces [risk:high] ([#4122](https://github.com/loro-dev/lody/issues/4122)) ([5398773](https://github.com/loro-dev/lody/commit/5398773c25bb3b6cffbf77fa66dca87a825af2ee))
- **mobile:** persist native personal-device custody [risk:high] ([#4110](https://github.com/loro-dev/lody/issues/4110)) ([63db101](https://github.com/loro-dev/lody/commit/63db101dc3bb3ba4c3794c13c292a858c47a13b9))
- release 20261105 ([#4213](https://github.com/loro-dev/lody/issues/4213)) ([7cc5ae4](https://github.com/loro-dev/lody/commit/7cc5ae47f2ef82a3f44a132309dfc20871c3e7e8))
- select push provider by environment flag [risk:high] ([#4211](https://github.com/loro-dev/lody/issues/4211)) ([c7b70d0](https://github.com/loro-dev/lody/commit/c7b70d028867dd0abeea3b65d3f1cdf92b743d3e))

### Bug Fixes

- deliver the epoch key after a phone account-pairing approval [risk:high] ([#4184](https://github.com/loro-dev/lody/issues/4184)) ([c5f0580](https://github.com/loro-dev/lody/commit/c5f05808d0c28bb3d622db5f66c72cc74b3a80cf))
- **mobile:** recover scoped Home Screen widget caches [risk:high] ([#3971](https://github.com/loro-dev/lody/issues/3971)) ([5813b9d](https://github.com/loro-dev/lody/commit/5813b9d6834de4261c4c0ab121ca45be236ee271))
- **mobile:** refresh iOS pod lock path [risk:high] ([#4187](https://github.com/loro-dev/lody/issues/4187)) ([e1fac7a](https://github.com/loro-dev/lody/commit/e1fac7a1efcbd35b6be90ac232611fa32c71c7c3))
- **mobile:** sync iOS Pods with frozen peer resolution [risk:high] ([#4190](https://github.com/loro-dev/lody/issues/4190)) ([945bae3](https://github.com/loro-dev/lody/commit/945bae3305fc550cbf0bf8997c04c153bb4ab3b2))
- type ([45f34e8](https://github.com/loro-dev/lody/commit/45f34e86fecc8293d5802babf41e556f08adf3f3))

## [0.109.0](https://github.com/loro-dev/lody/compare/lody-mobile-v0.108.1...lody-mobile-v0.109.0) (2026-10-30)

### Features

- **mobile:** adapt iOS viewport to foldable displays [risk:medium] ([#3886](https://github.com/loro-dev/lody/issues/3886)) ([66a5dd7](https://github.com/loro-dev/lody/commit/66a5dd79797008136e4abb061f13c6dff19ed3fc))

### Bug Fixes

- build iOS releases with Xcode 27.1 [risk:high] ([#3888](https://github.com/loro-dev/lody/issues/3888)) ([230c212](https://github.com/loro-dev/lody/commit/230c21229ff479a9706699e4b080026ab49c8f2d))
- pod ([97d1d6b](https://github.com/loro-dev/lody/commit/97d1d6b680f88fe4e45070f359203ac4cf9b3b7c))
- redact mobile boot exception metadata [risk:high] ([#3901](https://github.com/loro-dev/lody/issues/3901)) ([d377d6b](https://github.com/loro-dev/lody/commit/d377d6b72ebe914cdfd1b593caff811c310a8597))
- test ([121f0a8](https://github.com/loro-dev/lody/commit/121f0a804b5bf2a541e629dc31cb69837909b9a8))

## [0.108.1](https://github.com/loro-dev/lody/compare/lody-mobile-v0.108.0...lody-mobile-v0.108.1) (2026-10-24)

### Chores

- **lody-mobile:** Synchronize lody-clients versions

## [0.108.0](https://github.com/loro-dev/lody/compare/lody-mobile-v0.107.2...lody-mobile-v0.108.0) (2026-10-24)

### Features

- release 2026-1024 ([#3844](https://github.com/loro-dev/lody/issues/3844)) ([4bb9ce1](https://github.com/loro-dev/lody/commit/4bb9ce14326f561959a7142739647cdc4a6629fe))

### Bug Fixes

- test ([ecdd17e](https://github.com/loro-dev/lody/commit/ecdd17ea3ee9ff3050e94ddf06f56814e86a8bdc))

## [0.107.2](https://github.com/loro-dev/lody/compare/lody-mobile-v0.107.1...lody-mobile-v0.107.2) (2026-10-19)

### Chores

- **lody-mobile:** Synchronize lody-clients versions

## [0.107.1](https://github.com/loro-dev/lody/compare/lody-mobile-v0.107.0...lody-mobile-v0.107.1) (2026-10-19)

### Chores

- **lody-mobile:** Synchronize lody-clients versions

## [0.107.0](https://github.com/loro-dev/lody/compare/lody-mobile-v0.106.0...lody-mobile-v0.107.0) (2026-10-19)

### Features

- attach client diagnostics to bug reports [risk:high] ([027c4c5](https://github.com/loro-dev/lody/commit/027c4c507418e689c9b0ffcb777e1ff6083a7bee))
- deliver compatible native outcome notifications [risk:high] ([#3779](https://github.com/loro-dev/lody/issues/3779)) ([f91f796](https://github.com/loro-dev/lody/commit/f91f7961df64d531c12b70eb1457633c176162c5))

### Bug Fixes

- support iOS 16.4 across mobile runtime and workers [risk:medium] ([#3797](https://github.com/loro-dev/lody/issues/3797)) ([3a50e38](https://github.com/loro-dev/lody/commit/3a50e38f422fd0e24cde753e77a655ad4b4cc3be))

## [0.106.0](https://github.com/loro-dev/lody/compare/lody-mobile-v0.105.0...lody-mobile-v0.106.0) (2026-10-16)

### Features

- **mobile:** add subscription allowance widgets [risk:high] ([#3785](https://github.com/loro-dev/lody/issues/3785)) ([ae8d1ce](https://github.com/loro-dev/lody/commit/ae8d1ce9c109d0c22a6b3cfeb50bbdc8581731df))

## [0.105.0](https://github.com/loro-dev/lody/compare/lody-mobile-v0.104.0...lody-mobile-v0.105.0) (2026-10-15)

### Features

- **mobile:** add conversation and Token Home Screen widgets [risk:high] ([#3777](https://github.com/loro-dev/lody/issues/3777)) ([f625e8c](https://github.com/loro-dev/lody/commit/f625e8c85b24465b799522c479136db0b523f635))
- release 2026-1015 ([0455722](https://github.com/loro-dev/lody/commit/04557225d696e7a77236d85879ef7528620deb76))

### Bug Fixes

- **mobile:** add native full-data reset recovery [risk:high] ([#3773](https://github.com/loro-dev/lody/issues/3773)) ([1d92973](https://github.com/loro-dev/lody/commit/1d929738c2dbb1a6f25044822166f7303316acb4))

## [0.104.0](https://github.com/loro-dev/lody/compare/lody-mobile-v0.103.0...lody-mobile-v0.104.0) (2026-10-08)

### Features

- add Cloud runtime distribution for iOS simulator preview [risk:high] ([#3689](https://github.com/loro-dev/lody/issues/3689)) ([f0cd8ec](https://github.com/loro-dev/lody/commit/f0cd8ec442c5c63bf106600891743604706fe281))
- dsh fork ([aa0efdc](https://github.com/loro-dev/lody/commit/aa0efdc8e54b447d1e4d671b8d0d8e65a0644548))
- ios preview ([#3723](https://github.com/loro-dev/lody/issues/3723)) ([4e0deb9](https://github.com/loro-dev/lody/commit/4e0deb943f43fdb3f010cb76d2e69f50d285d479))
- publish Nightly mobile builds and APK downloads [risk:high] ([#3731](https://github.com/loro-dev/lody/issues/3731)) ([09546da](https://github.com/loro-dev/lody/commit/09546daf2bce2d045b0575aa260984fb4db2fc9c))
- release 2026-1008 ([e049b26](https://github.com/loro-dev/lody/commit/e049b2693691892c36dd05bfc28fe0b336f24bd2))

### Bug Fixes

- ios ([24ff664](https://github.com/loro-dev/lody/commit/24ff6648c5c62072efc1d449b880f44e9f3f2874))

## [0.103.0](https://github.com/loro-dev/lody/compare/lody-mobile-v0.102.0...lody-mobile-v0.103.0) (2026-09-30)

### Chores

- **lody-mobile:** Synchronize lody-clients versions

## [0.102.0](https://github.com/loro-dev/lody/compare/lody-mobile-v0.101.1...lody-mobile-v0.102.0) (2026-09-29)

### Features

- **mobile:** open on the committed theme, not the system appearance [risk:medium] ([#3694](https://github.com/loro-dev/lody/issues/3694)) ([552afb5](https://github.com/loro-dev/lody/commit/552afb5bf8f58e7d8fdc734549edf2b113653563))

## [0.101.1](https://github.com/loro-dev/lody/compare/lody-mobile-v0.101.0...lody-mobile-v0.101.1) (2026-09-29)

### Chores

- **lody-mobile:** Synchronize lody-clients versions

## [0.101.0](https://github.com/loro-dev/lody/compare/lody-mobile-v0.100.0...lody-mobile-v0.101.0) (2026-09-28)

### Features

- acp sub agent ([fa36d5a](https://github.com/loro-dev/lody/commit/fa36d5aae7a3d8a681abc6792aee0a0cc64f86e9))
- **preview:** integrate Quick Tunnel cloud control [risk:high] ([#3648](https://github.com/loro-dev/lody/issues/3648)) ([c51315f](https://github.com/loro-dev/lody/commit/c51315f4df4d64e91e517d0748b92c72d8b791bf))
- release 2026-09-28 ([#3686](https://github.com/loro-dev/lody/issues/3686)) ([388868c](https://github.com/loro-dev/lody/commit/388868c68db5a163df4385929384b6cdf0d4af29))
- release github fix ([#3677](https://github.com/loro-dev/lody/issues/3677)) ([49bdc43](https://github.com/loro-dev/lody/commit/49bdc43e48d6ab458eb7cae151dc8df4262d2f84))

### Bug Fixes

- compile @lody/ui StyleX sources in web, mobile, and Electron Vite builds [risk:medium] ([#3657](https://github.com/loro-dev/lody/issues/3657)) ([9e76a5d](https://github.com/loro-dev/lody/commit/9e76a5dab08bd06bc56539cb0570237181f5691a))
- icon ([9bc1027](https://github.com/loro-dev/lody/commit/9bc1027539e57bbce9d53b09f208fcb3bc4bba7b))
- refresh nightly PRs on private main updates [risk:high] ([#3669](https://github.com/loro-dev/lody/issues/3669)) ([5eea51d](https://github.com/loro-dev/lody/commit/5eea51d3922b6718f7cbdf21fcacfbcba5f0ca18))

## [0.100.0](https://github.com/loro-dev/lody/compare/lody-mobile-v0.99.0...lody-mobile-v0.100.0) (2026-09-23)

### Features

- release 2026-0923 ([6fa7e69](https://github.com/loro-dev/lody/commit/6fa7e69d652246f97c45829406cef18571263fad))

## [0.99.0](https://github.com/loro-dev/lody/compare/lody-mobile-v0.98.0...lody-mobile-v0.99.0) (2026-09-22)

### Features

- **mobile:** add alternate iOS app icon [risk:medium] ([#3640](https://github.com/loro-dev/lody/issues/3640)) ([4d70563](https://github.com/loro-dev/lody/commit/4d70563ee573f153fefd56196bd943671b7aad37))
- **release:** promote main for 0.99.0 [risk:high] ([5f4db7e](https://github.com/loro-dev/lody/commit/5f4db7e2085f780fad3a4acc0584ddb36079c663))

## [0.98.0](https://github.com/loro-dev/lody/compare/lody-mobile-v0.97.2...lody-mobile-v0.98.0) (2026-09-21)

### Chores

- **lody-mobile:** Synchronize lody-clients versions

## [0.97.2](https://github.com/loro-dev/lody/compare/lody-mobile-v0.97.1...lody-mobile-v0.97.2) (2026-09-19)

### Chores

- **lody-mobile:** Synchronize lody-clients versions

## [0.97.1](https://github.com/loro-dev/lody/compare/lody-mobile-v0.97.0...lody-mobile-v0.97.1) (2026-09-19)

### Chores

- **lody-mobile:** Synchronize lody-clients versions

## [0.97.0](https://github.com/loro-dev/lody/compare/lody-mobile-v0.96.1...lody-mobile-v0.97.0) (2026-09-18)

### Chores

- **lody-mobile:** Synchronize lody-clients versions

## [0.96.1](https://github.com/loro-dev/lody/compare/lody-mobile-v0.96.0...lody-mobile-v0.96.1) (2026-09-18)

### Chores

- **lody-mobile:** Synchronize lody-clients versions

## [0.96.0](https://github.com/loro-dev/lody/compare/lody-mobile-v0.95.0...lody-mobile-v0.96.0) (2026-09-17)

### Chores

- **lody-mobile:** Synchronize lody-clients versions

## [0.95.0](https://github.com/loro-dev/lody/compare/lody-mobile-v0.94.0...lody-mobile-v0.95.0) (2026-09-17)

### Features

- release 2026-0917 ([16293b5](https://github.com/loro-dev/lody/commit/16293b52d15ec4eb88a1f5281ef4b32a72e1f83d))

### Bug Fixes

- **mobile:** recover iOS WebView that resumes without a document [risk:medium] ([#3606](https://github.com/loro-dev/lody/issues/3606)) ([b142af0](https://github.com/loro-dev/lody/commit/b142af07d688a27046bfe7b334bdead822fb892a))

## [0.94.0](https://github.com/loro-dev/lody/compare/lody-mobile-v0.93.3...lody-mobile-v0.94.0) (2026-09-15)

### Features

- add live read-only session sharing service [risk:high] ([a33a830](https://github.com/loro-dev/lody/commit/a33a830b49517b7295321fb8aea0e6fe6e344727))

## [0.93.3](https://github.com/loro-dev/lody/compare/lody-mobile-v0.93.2...lody-mobile-v0.93.3) (2026-09-11)

### Chores

- **lody-mobile:** Synchronize lody-clients versions

## [0.93.2](https://github.com/loro-dev/lody/compare/lody-mobile-v0.93.1...lody-mobile-v0.93.2) (2026-09-11)

### Chores

- **lody-mobile:** Synchronize lody-clients versions

## [0.93.1](https://github.com/loro-dev/lody/compare/lody-mobile-v0.93.0...lody-mobile-v0.93.1) (2026-09-11)

### Chores

- **lody-mobile:** Synchronize lody-clients versions

## [0.93.0](https://github.com/loro-dev/lody/compare/lody-mobile-v0.92.1...lody-mobile-v0.93.0) (2026-09-11)

### Features

- release 2026-0911 ([#3571](https://github.com/loro-dev/lody/issues/3571)) ([eb0d4a3](https://github.com/loro-dev/lody/commit/eb0d4a3961ba4a39623a7f5738648e4faaa661d7))

### Bug Fixes

- ignore generated iOS SwiftPM artifacts ([eb0d4a3](https://github.com/loro-dev/lody/commit/eb0d4a3961ba4a39623a7f5738648e4faaa661d7))
- ignore generated iOS SwiftPM artifacts ([1cf62f2](https://github.com/loro-dev/lody/commit/1cf62f2ec564c2c7016ceb5454b6431cbd092bc5))

## [0.92.1](https://github.com/loro-dev/lody/compare/lody-mobile-v0.92.0...lody-mobile-v0.92.1) (2026-09-07)

### Chores

- **lody-mobile:** Synchronize lody-clients versions

## [0.92.0](https://github.com/loro-dev/lody/compare/lody-mobile-v0.91.1...lody-mobile-v0.92.0) (2026-09-07)

### Chores

- **lody-mobile:** Synchronize lody-clients versions

## [0.91.1](https://github.com/loro-dev/lody/compare/lody-mobile-v0.91.0...lody-mobile-v0.91.1) (2026-09-05)

### Chores

- **lody-mobile:** Synchronize lody-clients versions

## [0.91.0](https://github.com/loro-dev/lody/compare/lody-mobile-v0.90.1...lody-mobile-v0.91.0) (2026-09-05)

### Chores

- **lody-mobile:** Synchronize lody-clients versions

## [0.90.1](https://github.com/loro-dev/lody/compare/lody-mobile-v0.90.0...lody-mobile-v0.90.1) (2026-09-04)

### Chores

- **lody-mobile:** Synchronize lody-clients versions

## [0.90.0](https://github.com/loro-dev/lody/compare/lody-mobile-v0.89.4...lody-mobile-v0.90.0) (2026-09-04)

### Chores

- **lody-mobile:** Synchronize lody-clients versions

## [0.89.4](https://github.com/loro-dev/lody/compare/lody-mobile-v0.89.3...lody-mobile-v0.89.4) (2026-09-02)

### Chores

- **lody-mobile:** Synchronize lody-clients versions

## [0.89.3](https://github.com/loro-dev/lody/compare/lody-mobile-v0.89.2...lody-mobile-v0.89.3) (2026-09-01)

### Chores

- **lody-mobile:** Synchronize lody-clients versions

## [0.89.2](https://github.com/loro-dev/lody/compare/lody-mobile-v0.89.1...lody-mobile-v0.89.2) (2026-09-01)

### Chores

- **lody-mobile:** Synchronize lody-clients versions

## [0.89.1](https://github.com/loro-dev/lody/compare/lody-mobile-v0.89.0...lody-mobile-v0.89.1) (2026-09-01)

### Chores

- **lody-mobile:** Synchronize lody-clients versions

## [0.89.0](https://github.com/loro-dev/lody/compare/lody-mobile-v0.88.1...lody-mobile-v0.89.0) (2026-08-31)

### Chores

- **lody-mobile:** Synchronize lody-clients versions

## [0.88.1](https://github.com/loro-dev/lody/compare/lody-mobile-v0.88.0...lody-mobile-v0.88.1) (2026-08-29)

### Chores

- **lody-mobile:** Synchronize lody-clients versions

## [0.88.0](https://github.com/loro-dev/lody/compare/lody-mobile-v0.87.0...lody-mobile-v0.88.0) (2026-08-28)

### Chores

- **lody-mobile:** Synchronize lody-clients versions

## [0.88.0](https://github.com/loro-dev/lody/compare/lody-mobile-v0.87.0...lody-mobile-v0.88.0) (2026-08-28)

### Chores

- **lody-mobile:** Synchronize lody-clients versions

## [0.88.0](https://github.com/loro-dev/lody/compare/lody-mobile-v0.87.0...lody-mobile-v0.88.0) (2026-08-28)

### Chores

- **lody-mobile:** Synchronize lody-clients versions

## [0.87.0](https://github.com/loro-dev/lody/compare/lody-mobile-v0.86.2...lody-mobile-v0.87.0) (2026-08-26)

### Chores

- **lody-mobile:** Synchronize lody-clients versions

## [0.86.2](https://github.com/loro-dev/lody/compare/lody-mobile-v0.86.1...lody-mobile-v0.86.2) (2026-08-26)

### Chores

- **lody-mobile:** Synchronize lody-clients versions

## [0.86.1](https://github.com/loro-dev/lody/compare/lody-mobile-v0.86.0...lody-mobile-v0.86.1) (2026-08-26)

### Chores

- **lody-mobile:** Synchronize lody-clients versions

## [0.86.0](https://github.com/loro-dev/lody/compare/lody-mobile-v0.85.0...lody-mobile-v0.86.0) (2026-08-25)

### Features

- **mobile:** request App Store reviews [risk:medium] ([#3455](https://github.com/loro-dev/lody/issues/3455)) ([7b2fb22](https://github.com/loro-dev/lody/commit/7b2fb22a2a8e9db071dbe9e4ec16e079bb7af760))
- release 2026-0825 ([#3471](https://github.com/loro-dev/lody/issues/3471)) ([d1f0c38](https://github.com/loro-dev/lody/commit/d1f0c383aa0502e97ef09149f975bde0f090ca2b))

### Bug Fixes

- fix: ([e96cc9c](https://github.com/loro-dev/lody/commit/e96cc9c5560b244d2362128e1b56d30cf4a31d89))
- align main release metadata [risk:high] ([b4516b6](https://github.com/loro-dev/lody/commit/b4516b68f2b50f628336116b27c2eaf875feef20))
- main release metadata sync ([#3469](https://github.com/loro-dev/lody/issues/3469)) ([6a44ea3](https://github.com/loro-dev/lody/commit/6a44ea3b0b0ea36c39fa278658ba29c6737f515a))
- **mobile:** serve bundled emoji picker data ([#3467](https://github.com/loro-dev/lody/issues/3467)) ([61ef4cf](https://github.com/loro-dev/lody/commit/61ef4cf99177c8b82de1c07efb5fc2e11807370e))
- release main ([#3464](https://github.com/loro-dev/lody/issues/3464)) ([e96cc9c](https://github.com/loro-dev/lody/commit/e96cc9c5560b244d2362128e1b56d30cf4a31d89))

## [0.85.0](https://github.com/loro-dev/lody/compare/lody-mobile-v0.84.0...lody-mobile-v0.85.0) (2026-08-22)

### Bug Fixes

- **mobile:** remove changelog conflict marker ([#3450](https://github.com/loro-dev/lody/issues/3450)) ([d7bbd56](https://github.com/loro-dev/lody/commit/d7bbd567803a071284a6fd97d14afbd5d5408dc3))

## [0.84.0](https://github.com/loro-dev/lody/compare/lody-mobile-v0.83.0...lody-mobile-v0.84.0) (2026-08-21)

### Features

- **oss:** publish 0.84.0 public client updates [risk:high] ([#3446](https://github.com/loro-dev/lody/issues/3446)) ([6ee42f0](https://github.com/loro-dev/lody/commit/6ee42f015cd6a057b85debcb0c6c88161a2ca223))

## [0.83.0](https://github.com/loro-dev/lody/compare/lody-mobile-v0.82.1...lody-mobile-v0.83.0) (2026-08-19)

### Chores

- **lody-mobile:** Synchronize lody-clients versions

## [0.82.1](https://github.com/loro-dev/lody/compare/lody-mobile-v0.82.0...lody-mobile-v0.82.1) (2026-08-18)

### Chores

- **lody-mobile:** Synchronize lody-clients versions

## [0.82.0](https://github.com/loro-dev/lody/compare/lody-mobile-v0.81.1...lody-mobile-v0.82.0) (2026-08-18)

### Chores

- **lody-mobile:** Synchronize lody-clients versions

## [0.81.1](https://github.com/loro-dev/lody/compare/lody-mobile-v0.81.0...lody-mobile-v0.81.1) (2026-08-14)

### Chores

- **lody-mobile:** Synchronize lody-clients versions

## [0.81.0](https://github.com/loro-dev/lody/compare/lody-mobile-v0.80.0...lody-mobile-v0.81.0) (2026-08-14)

### Features

- release 2026-0814 ([5f8e3ce](https://github.com/loro-dev/lody/commit/5f8e3cee901356ad81d5e82ebdfc360c06d2df73))

## [0.80.0](https://github.com/loro-dev/lody/compare/lody-mobile-v0.79.2...lody-mobile-v0.80.0) (2026-08-14)

### Chores

- **lody-mobile:** Synchronize lody-clients versions

## [0.79.2](https://github.com/loro-dev/lody/compare/lody-mobile-v0.79.1...lody-mobile-v0.79.2) (2026-08-13)

### Chores

- **lody-mobile:** Synchronize lody-clients versions

## [0.79.1](https://github.com/loro-dev/lody/compare/lody-mobile-v0.79.0...lody-mobile-v0.79.1) (2026-08-13)

### Chores

- **lody-mobile:** Synchronize lody-clients versions

## [0.79.0](https://github.com/loro-dev/lody/compare/lody-mobile-v0.78.0...lody-mobile-v0.79.0) (2026-08-12)

### Chores

- **lody-mobile:** Synchronize lody-clients versions

## [0.78.0](https://github.com/loro-dev/lody/compare/lody-mobile-v0.77.2...lody-mobile-v0.78.0) (2026-08-11)

### Documentation

- refresh agent context and architecture references ([ddd2861](https://github.com/loro-dev/lody/commit/ddd2861561f335b8aff64ccd470a221511b30428))

## [0.77.2](https://github.com/loro-dev/lody/compare/lody-mobile-v0.77.1...lody-mobile-v0.77.2) (2026-08-11)

### Bug Fixes

- oss version ([919f1f4](https://github.com/loro-dev/lody/commit/919f1f4f7fa175bff6ec810edba2af41defc4240))

## [0.77.1](https://github.com/loro-dev/lody/compare/lody-mobile-v0.77.0...lody-mobile-v0.77.1) (2026-08-10)

### Chores

- **lody-mobile:** Synchronize lody-clients versions

## [0.77.0](https://github.com/loro-dev/lody/compare/lody-mobile-v0.76.1...lody-mobile-v0.77.0) (2026-08-10)

### Features

- platform provider contracts for the open-source split (P0 M1) ([2aad14a](https://github.com/loro-dev/lody/commit/2aad14a00f89d238c73f8c7ead5df3af0a946542))
- release 2026-0810 ([28915bb](https://github.com/loro-dev/lody/commit/28915bb8d8a7783677e44b55b5fb1232ea76b8f5))

### Bug Fixes

- **analytics:** defer startup telemetry [risk:medium] ([#3302](https://github.com/loro-dev/lody/issues/3302)) ([07d9bab](https://github.com/loro-dev/lody/commit/07d9babff23eaa8756576e129348ef8dcf29e21e))
- **electron:** share safe top-level-await transform [risk:medium] ([fe32c5d](https://github.com/loro-dev/lody/commit/fe32c5d1bbdafc92d4669f96a58e83ff636032d0))
- mobile build ([4334d89](https://github.com/loro-dev/lody/commit/4334d8979e47f227e6baa00dd321d278c62f8b45))
- **mobile:** require explicit app launch from web [risk:medium] ([#3315](https://github.com/loro-dev/lody/issues/3315)) ([c867438](https://github.com/loro-dev/lody/commit/c867438793f796c517913a933dcea5df1a4ae13e))

### Refactors

- consume public source as submodule ([43e4d24](https://github.com/loro-dev/lody/commit/43e4d24c8d454ade57fbf98275d6e30721869fb7))
- keep web and mobile clients private ([a454653](https://github.com/loro-dev/lody/commit/a454653be9fc20c838bfab3c1fbde3f08406e3a8))

## [0.58.0-next.56](https://github.com/loro-dev/lody/compare/lody-mobile-v0.58.0-next.55...lody-mobile-v0.58.0-next.56) (2026-08-10)

### Chores

- **lody-mobile:** Synchronize lody-clients versions

## [0.76.1](https://github.com/loro-dev/lody/compare/lody-mobile-v0.76.0...lody-mobile-v0.76.1) (2026-08-03)

### Chores

- **lody-mobile:** Synchronize lody-clients versions

## [0.76.0](https://github.com/loro-dev/lody/compare/lody-mobile-v0.75.1...lody-mobile-v0.76.0) (2026-08-03)

### Chores

- **lody-mobile:** Synchronize lody-clients versions

## [0.58.0-next.53](https://github.com/loro-dev/lody/compare/lody-mobile-v0.58.0-next.52...lody-mobile-v0.58.0-next.53) (2026-08-10)

### Bug Fixes

- mobile build ([4334d89](https://github.com/loro-dev/lody/commit/4334d8979e47f227e6baa00dd321d278c62f8b45))

## [0.58.0-next.52](https://github.com/loro-dev/lody/compare/lody-mobile-v0.58.0-next.51...lody-mobile-v0.58.0-next.52) (2026-08-07)

### Chores

- **lody-mobile:** Synchronize lody-clients versions

## [0.58.0-next.51](https://github.com/loro-dev/lody/compare/lody-mobile-v0.58.0-next.50...lody-mobile-v0.58.0-next.51) (2026-08-06)

### Features

- platform provider contracts for the open-source split (P0 M1) ([2aad14a](https://github.com/loro-dev/lody/commit/2aad14a00f89d238c73f8c7ead5df3af0a946542))

### Bug Fixes

- **analytics:** defer startup telemetry [risk:medium] ([#3302](https://github.com/loro-dev/lody/issues/3302)) ([07d9bab](https://github.com/loro-dev/lody/commit/07d9babff23eaa8756576e129348ef8dcf29e21e))
- **electron:** share safe top-level-await transform [risk:medium] ([fe32c5d](https://github.com/loro-dev/lody/commit/fe32c5d1bbdafc92d4669f96a58e83ff636032d0))
- **mobile:** require explicit app launch from web [risk:medium] ([#3315](https://github.com/loro-dev/lody/issues/3315)) ([c867438](https://github.com/loro-dev/lody/commit/c867438793f796c517913a933dcea5df1a4ae13e))

### Refactors

- consume public source as submodule ([43e4d24](https://github.com/loro-dev/lody/commit/43e4d24c8d454ade57fbf98275d6e30721869fb7))
- keep web and mobile clients private ([a454653](https://github.com/loro-dev/lody/commit/a454653be9fc20c838bfab3c1fbde3f08406e3a8))

## [0.76.0](https://github.com/loro-dev/lody/compare/lody-mobile-v0.75.1...lody-mobile-v0.76.0) (2026-08-03)

### Chores

- **lody-mobile:** Synchronize lody-clients versions

## [0.75.1](https://github.com/loro-dev/lody/compare/lody-mobile-v0.75.0...lody-mobile-v0.75.1) (2026-08-02)

### Chores

- **lody-mobile:** Synchronize lody-clients versions

## [0.75.0](https://github.com/loro-dev/lody/compare/lody-mobile-v0.74.0...lody-mobile-v0.75.0) (2026-08-02)

### Features

- launch underwater landing and unified site docs
  ([#2921](https://github.com/loro-dev/lody/issues/2921))
  ([92f7da2](https://github.com/loro-dev/lody/commit/92f7da2ee304292305ca628d9d87df56fc6ded78))

## [0.74.0](https://github.com/loro-dev/lody/compare/lody-mobile-v0.73.0...lody-mobile-v0.74.0) (2026-07-31)

### Features

- replace session preview with browser
  ([ba84202](https://github.com/loro-dev/lody/commit/ba84202dc018e38986cab2dc2ddc6ca4efcb74c4))

### Bug Fixes

- mobile style
  ([b25d8d1](https://github.com/loro-dev/lody/commit/b25d8d17f363530dda46383dc6b8b098c1fe013b))

## [0.73.0](https://github.com/loro-dev/lody/compare/lody-mobile-v0.72.0...lody-mobile-v0.73.0) (2026-07-26)

### Chores

- **lody-mobile:** Synchronize lody-clients versions

## [0.72.0](https://github.com/loro-dev/lody/compare/lody-mobile-v0.71.5...lody-mobile-v0.72.0) (2026-07-25)

### Chores

- **lody-mobile:** Synchronize lody-clients versions

## [0.71.5](https://github.com/loro-dev/lody/compare/lody-mobile-v0.71.4...lody-mobile-v0.71.5) (2026-07-24)

### Chores

- **lody-mobile:** Synchronize lody-clients versions

## [0.71.4](https://github.com/loro-dev/lody/compare/lody-mobile-v0.71.3...lody-mobile-v0.71.4) (2026-07-23)

### Chores

- **lody-mobile:** Synchronize lody-clients versions

## [0.71.3](https://github.com/loro-dev/lody/compare/lody-mobile-v0.71.2...lody-mobile-v0.71.3) (2026-07-23)

### Chores

- **lody-mobile:** Synchronize lody-clients versions

## [0.71.2](https://github.com/loro-dev/lody/compare/lody-mobile-v0.71.1...lody-mobile-v0.71.2) (2026-07-22)

### Chores

- **lody-mobile:** Synchronize lody-clients versions

## [0.71.1](https://github.com/loro-dev/lody/compare/lody-mobile-v0.71.0...lody-mobile-v0.71.1) (2026-07-22)

### Bug Fixes

- preserve mobile TLA initialization order
  ([#3048](https://github.com/loro-dev/lody/issues/3048))
  ([f85939f](https://github.com/loro-dev/lody/commit/f85939f1c6e931771bc67860462888590528a7d5))

## [0.71.0](https://github.com/loro-dev/lody/compare/lody-mobile-v0.70.1...lody-mobile-v0.71.0) (2026-07-22)

### Features

- add VibeLoft web telemetry
  ([#3014](https://github.com/loro-dev/lody/issues/3014))
  ([0d3b79f](https://github.com/loro-dev/lody/commit/0d3b79f4d035bc6c72f04979ca043b7ee305f567))
- add VibeLoft web telemetry
  ([#3014](https://github.com/loro-dev/lody/issues/3014))
  ([0f68494](https://github.com/loro-dev/lody/commit/0f684942f5916bc70f327d622c8d54bef5428afa))

### Bug Fixes

- configure Vibeloft telemetry auth key
  ([#3029](https://github.com/loro-dev/lody/issues/3029))
  ([57be470](https://github.com/loro-dev/lody/commit/57be470a1179105977dc07e437b93de6fd1c7280))
- configure Vibeloft telemetry auth key
  ([#3029](https://github.com/loro-dev/lody/issues/3029))
  ([423fe63](https://github.com/loro-dev/lody/commit/423fe63aea77eaabdecfd0ae00f1068de053f0fe))
- hide billing flows on mobile
  ([#3000](https://github.com/loro-dev/lody/issues/3000))
  ([cb02e85](https://github.com/loro-dev/lody/commit/cb02e851691fe4e52d29e7e363a5cac47602101d))
- keep iOS push initialization independent
  ([#2978](https://github.com/loro-dev/lody/issues/2978))
  ([0623020](https://github.com/loro-dev/lody/commit/062302028fa891dd7340f98abc2119151ba671a3))
- repair shared settings typecheck
  ([0d79d51](https://github.com/loro-dev/lody/commit/0d79d51c27fd37d6feb84fc63e6fd4758d9dd68c))

## [0.70.1](https://github.com/loro-dev/lody/compare/lody-mobile-v0.70.0...lody-mobile-v0.70.1) (2026-07-17)

### Chores

- **lody-mobile:** Synchronize lody-clients versions

## [0.70.0](https://github.com/loro-dev/lody/compare/lody-mobile-v0.69.0...lody-mobile-v0.70.0) (2026-07-16)

### Chores

- **lody-mobile:** Synchronize lody-clients versions

## [0.57.1-next.45](https://github.com/loro-dev/lody/compare/lody-mobile-v0.57.1-next.44...lody-mobile-v0.57.1-next.45) (2026-07-16)

### Chores

- **lody-mobile:** Synchronize lody-clients versions

## [0.69.0](https://github.com/loro-dev/lody/compare/lody-mobile-v0.68.1...lody-mobile-v0.69.0) (2026-07-10)

### Chores

- **lody-mobile:** Synchronize lody-clients versions

## [0.68.1](https://github.com/loro-dev/lody/compare/lody-mobile-v0.68.0...lody-mobile-v0.68.1) (2026-07-08)

### Chores

- **lody-mobile:** Synchronize lody-clients versions

## [0.68.0](https://github.com/loro-dev/lody/compare/lody-mobile-v0.67.3...lody-mobile-v0.68.0) (2026-07-07)

### Chores

- **lody-mobile:** Synchronize lody-clients versions

## [0.67.3](https://github.com/loro-dev/lody/compare/lody-mobile-v0.67.2...lody-mobile-v0.67.3) (2026-07-07)

### Chores

- **lody-mobile:** Synchronize lody-clients versions

## [0.67.2](https://github.com/loro-dev/lody/compare/lody-mobile-v0.67.1...lody-mobile-v0.67.2) (2026-07-07)

### Chores

- **lody-mobile:** Synchronize lody-clients versions

## [0.67.1](https://github.com/loro-dev/lody/compare/lody-mobile-v0.67.0...lody-mobile-v0.67.1) (2026-07-07)

### Chores

- **lody-mobile:** Synchronize lody-clients versions

## [0.67.0](https://github.com/loro-dev/lody/compare/lody-mobile-v0.66.1...lody-mobile-v0.67.0) (2026-07-07)

### Bug Fixes

- android loro wasm init ([#2778](https://github.com/loro-dev/lody/issues/2778))
  ([0721118](https://github.com/loro-dev/lody/commit/0721118c50a69379fe2b8f1c35c06f084e067d6a))
- show mobile about build info
  ([#2774](https://github.com/loro-dev/lody/issues/2774))
  ([c1cecf1](https://github.com/loro-dev/lody/commit/c1cecf1eb18c31f4dc81ab7c482249872f810a59))

## [0.57.1-next.40](https://github.com/loro-dev/lody/compare/lody-mobile-v0.57.1-next.39...lody-mobile-v0.57.1-next.40) (2026-07-07)

### Chores

- **lody-mobile:** Synchronize lody-clients versions

## [0.57.1-next.39](https://github.com/loro-dev/lody/compare/lody-mobile-v0.57.1-next.38...lody-mobile-v0.57.1-next.39) (2026-07-07)

### Chores

- **lody-mobile:** Synchronize lody-clients versions

## [0.57.1-next.38](https://github.com/loro-dev/lody/compare/lody-mobile-v0.57.1-next.37...lody-mobile-v0.57.1-next.38) (2026-07-07)

### Chores

- **lody-mobile:** Synchronize lody-clients versions

## [0.57.1-next.37](https://github.com/loro-dev/lody/compare/lody-mobile-v0.57.1-next.36...lody-mobile-v0.57.1-next.37) (2026-07-06)

### Bug Fixes

- android loro wasm init ([#2778](https://github.com/loro-dev/lody/issues/2778))
  ([0721118](https://github.com/loro-dev/lody/commit/0721118c50a69379fe2b8f1c35c06f084e067d6a))
- show mobile about build info
  ([#2774](https://github.com/loro-dev/lody/issues/2774))
  ([c1cecf1](https://github.com/loro-dev/lody/commit/c1cecf1eb18c31f4dc81ab7c482249872f810a59))

## [0.57.1-next.36](https://github.com/loro-dev/lody/compare/lody-mobile-v0.57.1-next.35...lody-mobile-v0.57.1-next.36) (2026-07-02)

### Chores

- **lody-mobile:** Synchronize lody-clients versions

## [0.57.1-next.35](https://github.com/loro-dev/lody/compare/lody-mobile-v0.57.1-next.34...lody-mobile-v0.57.1-next.35) (2026-07-01)

### Features

- show Claude Code `fast` config option like Codex fast-mode
  ([#2727](https://github.com/loro-dev/lody/issues/2727))
  ([a8438bf](https://github.com/loro-dev/lody/commit/a8438bf35477b44e0ad1ff79852e837384f25bd8))

### Bug Fixes

- follow release version for iOS App Store release
  ([#2726](https://github.com/loro-dev/lody/issues/2726))
  ([a8438bf](https://github.com/loro-dev/lody/commit/a8438bf35477b44e0ad1ff79852e837384f25bd8))

## [0.66.1](https://github.com/loro-dev/lody/compare/lody-mobile-v0.66.0...lody-mobile-v0.66.1) (2026-07-03)

### Chores

- **lody-mobile:** Synchronize lody-clients versions

## [0.66.0](https://github.com/loro-dev/lody/compare/lody-mobile-v0.65.0...lody-mobile-v0.66.0) (2026-07-01)

### Chores

- **lody-mobile:** Synchronize lody-clients versions

## [0.65.0](https://github.com/loro-dev/lody/compare/lody-mobile-v0.64.2...lody-mobile-v0.65.0) (2026-06-30)

### Features

- add launch OS analytics
  ([#2423](https://github.com/loro-dev/lody/issues/2423))
  ([08f5d63](https://github.com/loro-dev/lody/commit/08f5d6339c8db19baeef3d89dd127d4013e5e65f))
- add live activity permission action feedback
  ([d9c4a57](https://github.com/loro-dev/lody/commit/d9c4a5754ab6f81e4ee4dc05f54e810d8fa845b6))
- add live activity permission actions
  ([9e31c09](https://github.com/loro-dev/lody/commit/9e31c0915af9aea196219f546145826b486636c7))
- add project file browsing for GitHub and local projects
  ([#2357](https://github.com/loro-dev/lody/issues/2357))
  ([a0a571c](https://github.com/loro-dev/lody/commit/a0a571c497124f2bde34da54079771f93b416a76))
- handle live activity permission actions
  ([a2fb1dd](https://github.com/loro-dev/lody/commit/a2fb1dd2023c162592c0eb57f4cc850c4a865dc1))
- record app version in analytics and show it in web About
  ([#2480](https://github.com/loro-dev/lody/issues/2480))
  ([05a3ad4](https://github.com/loro-dev/lody/commit/05a3ad4e6ad858eb40460c62df63f691ef6d530e))
- session file attachments across web, desktop, mobile, CLI, and agents
  ([#2451](https://github.com/loro-dev/lody/issues/2451))
  ([d87c6ad](https://github.com/loro-dev/lody/commit/d87c6ad1b365651c60ee4df978e9f977d5500681))
- show permission command in live activity
  ([10989c4](https://github.com/loro-dev/lody/commit/10989c4bc93de72c39dbe78418ac98e56074b713))

### Bug Fixes

- accept transient live activity permission responses
  ([668edff](https://github.com/loro-dev/lody/commit/668edffcc4a1e69790dbcce067a20213a1e7bdfa))
- add iOS camera privacy strings
  ([#2379](https://github.com/loro-dev/lody/issues/2379))
  ([30bd21d](https://github.com/loro-dev/lody/commit/30bd21d0e1f96bb6c96a1ca2ab1df32cadfaa685))
- bump android gradle plugin
  ([#2390](https://github.com/loro-dev/lody/issues/2390))
  ([a841eca](https://github.com/loro-dev/lody/commit/a841eca65802cdd3da1e9fe0a1e77015e67e1e1a))
- **ci:** use App Store Connect iOS build numbers
  ([#2465](https://github.com/loro-dev/lody/issues/2465))
  ([68efbd8](https://github.com/loro-dev/lody/commit/68efbd834308e055ea91fd44d30a2e46d069c8cc))
- clear live activity permission feedback
  ([bf4931d](https://github.com/loro-dev/lody/commit/bf4931d8b8e115e016b77dd9e7a58189564f7cce))
- fallback permission push after live activity failure
  ([c5d1302](https://github.com/loro-dev/lody/commit/c5d1302ad5408577d1a716c1ac5f318e3c8e4753))
- harden live activity permission handling
  ([a56d7d6](https://github.com/loro-dev/lody/commit/a56d7d6a67af55cc43da3095445d68159e719db8))
- highlight permission live activity state
  ([fe0ce0f](https://github.com/loro-dev/lody/commit/fe0ce0fe5e7a94cadcf3e83dbd3b43050161a12c))
- include live activity intent in app target
  ([92a330f](https://github.com/loro-dev/lody/commit/92a330fcfeabac5107c8f2416a692516e60742a3))
- keep live activity island badge inside frame
  ([#2441](https://github.com/loro-dev/lody/issues/2441))
  ([37031e8](https://github.com/loro-dev/lody/commit/37031e8f9d239b2c0ec651cb215d4479062e76ea))
- link failed live activity permission responses
  ([51ba7ba](https://github.com/loro-dev/lody/commit/51ba7ba0d378fa97ba5c65a0c3b590b5ddf4bc70))
- localize live activity permission UI
  ([#2386](https://github.com/loro-dev/lody/issues/2386))
  ([c452ceb](https://github.com/loro-dev/lody/commit/c452cebcc9ede2dabe53675b12a3eb5c04987d14))
- **mobile:** fix live activity widget configuration
  ([#2370](https://github.com/loro-dev/lody/issues/2370))
  ([5c2dcaf](https://github.com/loro-dev/lody/commit/5c2dcaff9f5020478822edfe9bcdca82d925ea26))
- **mobile:** in-app account deletion + iOS privacy manifest for App Store
  ([#2513](https://github.com/loro-dev/lody/issues/2513))
  ([6e1dad5](https://github.com/loro-dev/lody/commit/6e1dad578c41af5a18ad4999042fa7512cbf4c1a))
- **mobile:** in-app account deletion + iOS privacy manifest for App Store
  ([#2513](https://github.com/loro-dev/lody/issues/2513))
  ([f1a4bc9](https://github.com/loro-dev/lody/commit/f1a4bc9eccdae4c33174f17ed2d9965215e45e55))
- **mobile:** restore iOS location purpose string for App Store upload
  (ITMS-90683) ([#2626](https://github.com/loro-dev/lody/issues/2626))
  ([ddba9fc](https://github.com/loro-dev/lody/commit/ddba9fcbc16c614b510694b6dbd07da99c7b7825))
- prefer live activity permission alerts
  ([d1a2cd9](https://github.com/loro-dev/lody/commit/d1a2cd9d6223e55dadc47802bd9ae54b71aba2f5))
- remove duplicate live activity action URL helper
  ([7abc213](https://github.com/loro-dev/lody/commit/7abc2139eed845000a382d3cffa2c4b6ca712520))
- return dynamic island view
  ([8f4a819](https://github.com/loro-dev/lody/commit/8f4a8197085b14e39f819a410b0e3314096bf517))
- show live activity permission command
  ([#2389](https://github.com/loro-dev/lody/issues/2389))
  ([4fd7c3c](https://github.com/loro-dev/lody/commit/4fd7c3c77fbcce5f14f5d83841a2ba5df4214639))
- show mobile about app version
  ([#2350](https://github.com/loro-dev/lody/issues/2350))
  ([341d7a0](https://github.com/loro-dev/lody/commit/341d7a0958c22bc52c695aa87acb06d9cf480df2))
- simplify live activity permission layout
  ([c1445b3](https://github.com/loro-dev/lody/commit/c1445b369c9e7595ccec94e795fb05f047f92f5d))
- simplify permission live activity layout
  ([b71fb9c](https://github.com/loro-dev/lody/commit/b71fb9c5c0c282e2fff105e76d80f97f74242558))
- simplify permission live activity row
  ([8f35c98](https://github.com/loro-dev/lody/commit/8f35c986806e4a7009a9a64fd35a4d18f862c50d))
- stabilize mobile capacitor gradle paths
  ([#2392](https://github.com/loro-dev/lody/issues/2392))
  ([b2e4f75](https://github.com/loro-dev/lody/commit/b2e4f757da247044be43e274dd5b0593c2a74864))
- use live activity update alerts for permissions
  ([99801ad](https://github.com/loro-dev/lody/commit/99801ad7cf4ffff0c9f22829cb8eafff3592d684))
- windows
  ([8d7f473](https://github.com/loro-dev/lody/commit/8d7f4731d47732fb60baad5454d07e9549f89ea7))

### Documentation

- **cli:** add AGENTS.md noting ACP adapter source repos
  ([#2422](https://github.com/loro-dev/lody/issues/2422))
  ([8a90160](https://github.com/loro-dev/lody/commit/8a90160b8f6f25df53269e990da2d93fd5c4f184))
- **context:** add implementation discovery guides
  ([#2458](https://github.com/loro-dev/lody/issues/2458))
  ([0de9fd1](https://github.com/loro-dev/lody/commit/0de9fd144ad21b9bf7fcc8e72be5d4ef892aa343))
- feature & changelog
  ([37296d0](https://github.com/loro-dev/lody/commit/37296d0a05e20d9a7e5ea88f4dd8631435a2ae1c))

## [0.63.3](https://github.com/loro-dev/lody/compare/lody-mobile-v0.63.2...lody-mobile-v0.63.3) (2026-06-25)

### Chores

- **lody-mobile:** Synchronize lody-clients versions

## [0.63.2](https://github.com/loro-dev/lody/compare/lody-mobile-v0.63.1...lody-mobile-v0.63.2) (2026-06-24)

### Bug Fixes

- **mobile:** restore iOS location purpose string for App Store upload
  (ITMS-90683) ([#2626](https://github.com/loro-dev/lody/issues/2626))
  ([ddba9fc](https://github.com/loro-dev/lody/commit/ddba9fcbc16c614b510694b6dbd07da99c7b7825))

## [0.63.1](https://github.com/loro-dev/lody/compare/lody-mobile-v0.63.0...lody-mobile-v0.63.1) (2026-06-24)

### Bug Fixes

- windows
  ([8d7f473](https://github.com/loro-dev/lody/commit/8d7f4731d47732fb60baad5454d07e9549f89ea7))

## [0.63.0](https://github.com/loro-dev/lody/compare/lody-mobile-v0.62.0...lody-mobile-v0.63.0) (2026-06-24)

### Features

- session file attachments across web, desktop, mobile, CLI, and agents
  ([#2451](https://github.com/loro-dev/lody/issues/2451))
  ([d87c6ad](https://github.com/loro-dev/lody/commit/d87c6ad1b365651c60ee4df978e9f977d5500681))

### Bug Fixes

- **mobile:** in-app account deletion + iOS privacy manifest for App Store
  ([#2513](https://github.com/loro-dev/lody/issues/2513))
  ([6e1dad5](https://github.com/loro-dev/lody/commit/6e1dad578c41af5a18ad4999042fa7512cbf4c1a))
- **mobile:** in-app account deletion + iOS privacy manifest for App Store
  ([#2513](https://github.com/loro-dev/lody/issues/2513))
  ([f1a4bc9](https://github.com/loro-dev/lody/commit/f1a4bc9eccdae4c33174f17ed2d9965215e45e55))

### Documentation

- feature & changelog
  ([37296d0](https://github.com/loro-dev/lody/commit/37296d0a05e20d9a7e5ea88f4dd8631435a2ae1c))

## [0.57.1-next.30](https://github.com/loro-dev/lody/compare/lody-mobile-v0.57.1-next.29...lody-mobile-v0.57.1-next.30) (2026-06-24)

### Documentation

- feature & changelog
  ([37296d0](https://github.com/loro-dev/lody/commit/37296d0a05e20d9a7e5ea88f4dd8631435a2ae1c))

## [0.62.0](https://github.com/loro-dev/lody/compare/lody-mobile-v0.61.0...lody-mobile-v0.62.0) (2026-06-15)

### Chores

- **lody-mobile:** Synchronize lody-clients versions

## [0.61.0](https://github.com/loro-dev/lody/compare/lody-mobile-v0.60.1...lody-mobile-v0.61.0) (2026-06-15)

### Chores

- **lody-mobile:** Synchronize lody-clients versions

## [0.60.1](https://github.com/loro-dev/lody/compare/lody-mobile-v0.60.0...lody-mobile-v0.60.1) (2026-06-14)

### Chores

- **lody-mobile:** Synchronize lody-clients versions

## [0.60.0](https://github.com/loro-dev/lody/compare/lody-mobile-v0.59.1...lody-mobile-v0.60.0) (2026-06-14)

### Features

- record app version in analytics and show it in web About
  ([#2480](https://github.com/loro-dev/lody/issues/2480))
  ([05a3ad4](https://github.com/loro-dev/lody/commit/05a3ad4e6ad858eb40460c62df63f691ef6d530e))

### Bug Fixes

- **ci:** use App Store Connect iOS build numbers
  ([#2465](https://github.com/loro-dev/lody/issues/2465))
  ([68efbd8](https://github.com/loro-dev/lody/commit/68efbd834308e055ea91fd44d30a2e46d069c8cc))
- keep live activity island badge inside frame
  ([#2441](https://github.com/loro-dev/lody/issues/2441))
  ([37031e8](https://github.com/loro-dev/lody/commit/37031e8f9d239b2c0ec651cb215d4479062e76ea))

### Documentation

- **context:** add implementation discovery guides
  ([#2458](https://github.com/loro-dev/lody/issues/2458))
  ([0de9fd1](https://github.com/loro-dev/lody/commit/0de9fd144ad21b9bf7fcc8e72be5d4ef892aa343))

## [0.59.1](https://github.com/loro-dev/lody/compare/lody-mobile-v0.59.0...lody-mobile-v0.59.1) (2026-06-11)

### Chores

- **lody-mobile:** Synchronize lody-clients versions

## [0.59.0](https://github.com/loro-dev/lody/compare/lody-mobile-v0.58.1...lody-mobile-v0.59.0) (2026-06-11)

### Documentation

- **cli:** add AGENTS.md noting ACP adapter source repos
  ([#2422](https://github.com/loro-dev/lody/issues/2422))
  ([8a90160](https://github.com/loro-dev/lody/commit/8a90160b8f6f25df53269e990da2d93fd5c4f184))

## [0.57.1-next.16](https://github.com/loro-dev/lody/compare/lody-mobile-v0.57.1-next.15...lody-mobile-v0.57.1-next.16) (2026-06-11)

### Documentation

- **cli:** add AGENTS.md noting ACP adapter source repos
  ([#2422](https://github.com/loro-dev/lody/issues/2422))
  ([8a90160](https://github.com/loro-dev/lody/commit/8a90160b8f6f25df53269e990da2d93fd5c4f184))

## [0.57.1-next.15](https://github.com/loro-dev/lody/compare/lody-mobile-v0.57.1-next.14...lody-mobile-v0.57.1-next.15) (2026-06-11)

### Features

- add launch OS analytics
  ([#2423](https://github.com/loro-dev/lody/issues/2423))
  ([08f5d63](https://github.com/loro-dev/lody/commit/08f5d6339c8db19baeef3d89dd127d4013e5e65f))

## [0.57.1-next.14](https://github.com/loro-dev/lody/compare/lody-mobile-v0.57.1-next.13...lody-mobile-v0.57.1-next.14) (2026-06-11)

### Chores

- **lody-mobile:** Synchronize lody-clients versions

## [0.57.1-next.13](https://github.com/loro-dev/lody/compare/lody-mobile-v0.57.1-next.12...lody-mobile-v0.57.1-next.13) (2026-06-10)

### Chores

- **lody-mobile:** Synchronize lody-clients versions

## [0.57.1-next.12](https://github.com/loro-dev/lody/compare/lody-mobile-v0.57.1-next.11...lody-mobile-v0.57.1-next.12) (2026-06-10)

### Chores

- **lody-mobile:** Synchronize lody-clients versions

## [0.57.1-next.11](https://github.com/loro-dev/lody/compare/lody-mobile-v0.57.1-next.10...lody-mobile-v0.57.1-next.11) (2026-06-09)

### Bug Fixes

- add iOS camera privacy strings
  ([#2379](https://github.com/loro-dev/lody/issues/2379))
  ([30bd21d](https://github.com/loro-dev/lody/commit/30bd21d0e1f96bb6c96a1ca2ab1df32cadfaa685))
- bump android gradle plugin
  ([#2390](https://github.com/loro-dev/lody/issues/2390))
  ([a841eca](https://github.com/loro-dev/lody/commit/a841eca65802cdd3da1e9fe0a1e77015e67e1e1a))
- localize live activity permission UI
  ([#2386](https://github.com/loro-dev/lody/issues/2386))
  ([c452ceb](https://github.com/loro-dev/lody/commit/c452cebcc9ede2dabe53675b12a3eb5c04987d14))
- show live activity permission command
  ([#2389](https://github.com/loro-dev/lody/issues/2389))
  ([4fd7c3c](https://github.com/loro-dev/lody/commit/4fd7c3c77fbcce5f14f5d83841a2ba5df4214639))
- stabilize mobile capacitor gradle paths
  ([#2392](https://github.com/loro-dev/lody/issues/2392))
  ([b2e4f75](https://github.com/loro-dev/lody/commit/b2e4f757da247044be43e274dd5b0593c2a74864))

## [0.57.1-next.10](https://github.com/loro-dev/lody/compare/lody-mobile-v0.57.1-next.9...lody-mobile-v0.57.1-next.10) (2026-06-08)

### Bug Fixes

- **mobile:** fix live activity widget configuration
  ([#2370](https://github.com/loro-dev/lody/issues/2370))
  ([5c2dcaf](https://github.com/loro-dev/lody/commit/5c2dcaff9f5020478822edfe9bcdca82d925ea26))

## [0.57.1-next.9](https://github.com/loro-dev/lody/compare/lody-mobile-v0.57.1-next.8...lody-mobile-v0.57.1-next.9) (2026-06-07)

### Features

- add live activity permission action feedback
  ([d9c4a57](https://github.com/loro-dev/lody/commit/d9c4a5754ab6f81e4ee4dc05f54e810d8fa845b6))
- add project file browsing for GitHub and local projects
  ([#2357](https://github.com/loro-dev/lody/issues/2357))
  ([a0a571c](https://github.com/loro-dev/lody/commit/a0a571c497124f2bde34da54079771f93b416a76))

### Bug Fixes

- clear live activity permission feedback
  ([bf4931d](https://github.com/loro-dev/lody/commit/bf4931d8b8e115e016b77dd9e7a58189564f7cce))
- harden live activity permission handling
  ([a56d7d6](https://github.com/loro-dev/lody/commit/a56d7d6a67af55cc43da3095445d68159e719db8))
- link failed live activity permission responses
  ([51ba7ba](https://github.com/loro-dev/lody/commit/51ba7ba0d378fa97ba5c65a0c3b590b5ddf4bc70))
- use live activity update alerts for permissions
  ([99801ad](https://github.com/loro-dev/lody/commit/99801ad7cf4ffff0c9f22829cb8eafff3592d684))

## [0.57.1-next.8](https://github.com/loro-dev/lody/compare/lody-mobile-v0.57.1-next.7...lody-mobile-v0.57.1-next.8) (2026-06-06)

### Chores

- **lody-mobile:** Synchronize lody-clients versions

## [0.57.1-next.7](https://github.com/loro-dev/lody/compare/lody-mobile-v0.57.1-next.6...lody-mobile-v0.57.1-next.7) (2026-06-06)

### Chores

- **lody-mobile:** Synchronize lody-clients versions

## [0.57.1-next.6](https://github.com/loro-dev/lody/compare/lody-mobile-v0.57.1-next.5...lody-mobile-v0.57.1-next.6) (2026-06-06)

### Bug Fixes

- show mobile about app version
  ([#2350](https://github.com/loro-dev/lody/issues/2350))
  ([341d7a0](https://github.com/loro-dev/lody/commit/341d7a0958c22bc52c695aa87acb06d9cf480df2))

## [0.57.1-next.5](https://github.com/loro-dev/lody/compare/lody-mobile-v0.57.1-next.4...lody-mobile-v0.57.1-next.5) (2026-06-04)

### Bug Fixes

- prevent android keyboard double offset
  ([#2328](https://github.com/loro-dev/lody/issues/2328))
  ([e46e70e](https://github.com/loro-dev/lody/commit/e46e70ec5ac2bc6d5767923db695def8c26fa441))

## [0.57.1-next.4](https://github.com/loro-dev/lody/compare/lody-mobile-v0.57.1-next.3...lody-mobile-v0.57.1-next.4) (2026-06-02)

### Chores

- **lody-mobile:** Synchronize lody-clients versions

## [0.57.1-next.3](https://github.com/loro-dev/lody/compare/lody-mobile-v0.57.1-next.2...lody-mobile-v0.57.1-next.3) (2026-06-02)

### Chores

- **lody-mobile:** Synchronize lody-clients versions

## [0.57.1-next.2](https://github.com/loro-dev/lody/compare/lody-mobile-v0.57.1-next.1...lody-mobile-v0.57.1-next.2) (2026-06-02)

### Chores

- **lody-mobile:** Synchronize lody-clients versions

## [0.57.1-next.1](https://github.com/loro-dev/lody/compare/lody-mobile-v0.57.1-next...lody-mobile-v0.57.1-next.1) (2026-06-02)

### Chores

- **lody-mobile:** Synchronize lody-clients versions

## [0.57.1-next](https://github.com/loro-dev/lody/compare/lody-mobile-v0.57.0...lody-mobile-v0.57.1-next) (2026-06-02)

### Chores

- **lody-mobile:** Synchronize lody-clients versions

## [0.57.3](https://github.com/loro-dev/lody/compare/lody-mobile-v0.57.2...lody-mobile-v0.57.3) (2026-06-03)

### Bug Fixes

- ios ci
  ([0a4a96a](https://github.com/loro-dev/lody/commit/0a4a96ab3cdb790adaf889e11018b77606bab493))

## [0.57.2](https://github.com/loro-dev/lody/compare/lody-mobile-v0.57.1...lody-mobile-v0.57.2) (2026-06-03)

### Bug Fixes

- prevent android keyboard double offset
  ([#2328](https://github.com/loro-dev/lody/issues/2328))
  ([593cb3f](https://github.com/loro-dev/lody/commit/593cb3f59e49c72c211e828c2f6be6628283a3b5))

## [0.57.1](https://github.com/loro-dev/lody/compare/lody-mobile-v0.57.0...lody-mobile-v0.57.1) (2026-06-03)

### Chores

- **lody-mobile:** Synchronize lody-clients versions

## [0.57.0](https://github.com/loro-dev/lody/compare/lody-mobile-v0.56.0...lody-mobile-v0.57.0) (2026-06-02)

### Features

- Add Streamdown markdown rendering
  ([#2179](https://github.com/loro-dev/lody/issues/2179))
  ([c4b59ce](https://github.com/loro-dev/lody/commit/c4b59cead662546cbd03d1c1f04422460a2c779b))
- **analytics:** PostHog instrumentation foundation + all P0 events
  ([#2261](https://github.com/loro-dev/lody/issues/2261))
  ([73bd935](https://github.com/loro-dev/lody/commit/73bd935b783cc7b66c537d3f99d0c7faf5676122))
- migrate mobile home to Konsta UI
  ([c39db7a](https://github.com/loro-dev/lody/commit/c39db7a22fe5d3feb740d156ef2d08ec6cd69015))
- new mobile ui
  ([27a54f3](https://github.com/loro-dev/lody/commit/27a54f35b77d1e9ae72bb65d057d1c3e1d301c66))
- release 2026-0520
  ([82a9e79](https://github.com/loro-dev/lody/commit/82a9e7937111336073d703387f5f37b5114fd56c))
- release 2026-0527
  ([382cac2](https://github.com/loro-dev/lody/commit/382cac215c58a1e14178f8a0f80a35cfc90c5096))
- release 260507
  ([3709913](https://github.com/loro-dev/lody/commit/370991344148b47d99d180142c2f95b85f679883))
- upgrade to Tailwind 4 + Konsta 5 with ToolbarPane Tabbar
  ([5ad8a94](https://github.com/loro-dev/lody/commit/5ad8a948facb997c700f7fbee25346046a8e3be0))

### Bug Fixes

- **build:** emit [@fontsource](https://github.com/fontsource) fonts via
  @tailwindcss/vite plugin
  ([#2249](https://github.com/loro-dev/lody/issues/2249))
  ([e92007b](https://github.com/loro-dev/lody/commit/e92007bdf6afee6a138a2f50dd2f4ab511e02a11))
- complete tailwind v4 migration
  ([0150d6b](https://github.com/loro-dev/lody/commit/0150d6b62c1da850df412c06c216040b102fdef4))
- convex bug
  ([a89fc0c](https://github.com/loro-dev/lody/commit/a89fc0c3e527f2703dfe3b99c885f52f6852e2de))
- debug/claude acp prompt diagnostics
  ([#2139](https://github.com/loro-dev/lody/issues/2139))
  ([5a21455](https://github.com/loro-dev/lody/commit/5a21455d3e207070050772bc0fba06c88dbc8934))
- **mobile:** show boot-failure UI instead of white screen
  ([#2242](https://github.com/loro-dev/lody/issues/2242))
  ([0c7d375](https://github.com/loro-dev/lody/commit/0c7d375f19dab9da60b464c1f1f7107303e6a67d))
- **mobile:** use absolute Vite base so deep-route reloads find assets
  ([#2256](https://github.com/loro-dev/lody/issues/2256))
  ([444589c](https://github.com/loro-dev/lody/commit/444589c7ce8e6189935d248584d83769312db9e7))
- prevent desktop and mobile startup white screens
  ([#2201](https://github.com/loro-dev/lody/issues/2201))
  ([c87c2b5](https://github.com/loro-dev/lody/commit/c87c2b5ee623f8028e3b7d5998cb267d29948d8d))
- update opus 4.8
  ([4bcddda](https://github.com/loro-dev/lody/commit/4bcdddab2d57c0f272cdff8259b2932a85f858ab))
- update opus 4.8
  ([89d636d](https://github.com/loro-dev/lody/commit/89d636da43fd18a146241af91881c639b7e5bf88))

### Refactors

- rebuild mobile home around Konsta with iOS 26 aesthetic
  ([7ee8367](https://github.com/loro-dev/lody/commit/7ee83677dd03d4f6e556bc614dcc7eddfbd1c370))

### Documentation

- refresh mobile coupling audit after main merge
  ([2039016](https://github.com/loro-dev/lody/commit/203901620fe1e6ddd9d4ef178f52453a3003dba7))
