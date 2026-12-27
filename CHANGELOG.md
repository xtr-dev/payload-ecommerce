# Changelog

## [0.15.0](https://github.com/xtr-dev/payload-ecommerce/compare/v0.14.0...v0.15.0) - 2026-12-27

### Breaking
- store money as integer cents ([#127](https://github.com/xtr-dev/payload-ecommerce/issues/127)) ([e583fd1](https://github.com/xtr-dev/payload-ecommerce/commit/e583fd1b9cdf8317e5368f96d816dc7bcfe0db9d))

### Features
- make holding pending payments optional ([#133](https://github.com/xtr-dev/payload-ecommerce/issues/133)) ([29d66bf](https://github.com/xtr-dev/payload-ecommerce/commit/29d66bfb332a9409fca79ff73157b4a4aed6d9b8))
- track paid and refunded amounts on orders ([#131](https://github.com/xtr-dev/payload-ecommerce/issues/131)) ([a24a274](https://github.com/xtr-dev/payload-ecommerce/commit/a24a27464119cf74390902db851e6340825fd766))

### Fixes
- give the coupon status select its own enum name on Postgres ([#135](https://github.com/xtr-dev/payload-ecommerce/issues/135)) ([6a2ac54](https://github.com/xtr-dev/payload-ecommerce/commit/6a2ac540bcefb7d6321e7722d7236c3bffbe62f3))
- order ledger issues found in review of [#131](https://github.com/xtr-dev/payload-ecommerce/issues/131) ([#132](https://github.com/xtr-dev/payload-ecommerce/issues/132)) ([5b17d7e](https://github.com/xtr-dev/payload-ecommerce/commit/5b17d7ecc53590844e67de5db8ef1eddcc2cb8c4))
- read every batch of versions, and check coupon type against the draft ([#129](https://github.com/xtr-dev/payload-ecommerce/issues/129)) ([a243947](https://github.com/xtr-dev/payload-ecommerce/commit/a243947918a02f78da12b594634d06636c0cf86a))
- money in cents, issues found in review of [#127](https://github.com/xtr-dev/payload-ecommerce/issues/127) ([#128](https://github.com/xtr-dev/payload-ecommerce/issues/128)) ([3ea131f](https://github.com/xtr-dev/payload-ecommerce/commit/3ea131f14bf2676c4e6b5c8f98b89ce27cb5f3bc))

### Other
- drop source maps and template leftovers ([#134](https://github.com/xtr-dev/payload-ecommerce/issues/134)) ([0ace459](https://github.com/xtr-dev/payload-ecommerce/commit/0ace4593391683c61bfbbf71de6ded062faf15f8))
- fix findings from the third docs review ([#126](https://github.com/xtr-dev/payload-ecommerce/issues/126)) ([fb2cacc](https://github.com/xtr-dev/payload-ecommerce/commit/fb2cacc9ed45e02b820c54bc93cd64082acb7b7c))
- fix findings from the live docs review ([#124](https://github.com/xtr-dev/payload-ecommerce/issues/124)) ([4bd32ce](https://github.com/xtr-dev/payload-ecommerce/commit/4bd32ceb359910360954b5c42499b5089eef5caa))
- gate the status enum rename assertions on versions before 0.14.0 ([#125](https://github.com/xtr-dev/payload-ecommerce/issues/125)) ([7955fc4](https://github.com/xtr-dev/payload-ecommerce/commit/7955fc442095e926aa3c5a3c7bbfb8c8beec8ed3))

## [0.14.0](https://github.com/xtr-dev/payload-ecommerce/compare/v0.13.0...v0.14.0) - 2026-12-19

### Fixes
- give the product status select its own enum name on Postgres ([#115](https://github.com/xtr-dev/payload-ecommerce/issues/115)) ([44357ae](https://github.com/xtr-dev/payload-ecommerce/commit/44357aed2c5cc53ca6353c8e2ab8753d9ec9712f))

### Other
- fix examples found in the docs review ([#123](https://github.com/xtr-dev/payload-ecommerce/issues/123)) ([d7ada5b](https://github.com/xtr-dev/payload-ecommerce/commit/d7ada5bed21e415a9250439c3bcc040ab2fa4ab7))
- apply the documentation style ([#121](https://github.com/xtr-dev/payload-ecommerce/issues/121)) ([a60cdb2](https://github.com/xtr-dev/payload-ecommerce/commit/a60cdb21f9bbee1a22e01ea9a85890d4d713cfcc))

## [0.13.0](https://github.com/xtr-dev/payload-ecommerce/compare/v0.12.0...v0.13.0) - 2026-12-19

### Features
- add products.checkLine, the refusal addToCart would give a line ([#117](https://github.com/xtr-dev/payload-ecommerce/issues/117)) ([0092a0e](https://github.com/xtr-dev/payload-ecommerce/commit/0092a0e1bafe348976655838e7f56726c0b00d6f))

### Fixes
- allow @xtr-dev/payload-billing 0.20 ([#120](https://github.com/xtr-dev/payload-ecommerce/issues/120)) ([c54815e](https://github.com/xtr-dev/payload-ecommerce/commit/c54815e1a66b39e2297543c8ae963b38319a7463))
- allow @xtr-dev/payload-billing 0.19 ([#119](https://github.com/xtr-dev/payload-ecommerce/issues/119)) ([492fa41](https://github.com/xtr-dev/payload-ecommerce/commit/492fa410a901fb2c75cd080c0d9f2e4447066718))

### Other
- link the shared documentation style rule ([#118](https://github.com/xtr-dev/payload-ecommerce/issues/118)) ([1de64a4](https://github.com/xtr-dev/payload-ecommerce/commit/1de64a42c1fcbb5300035189dda71c4799673bcb))

## [0.12.0](https://github.com/xtr-dev/payload-ecommerce/compare/v0.11.1...v0.12.0) - 2026-12-18

### Features
- add sort and depth options to getProducts ([#112](https://github.com/xtr-dev/payload-ecommerce/issues/112)) ([67189f8](https://github.com/xtr-dev/payload-ecommerce/commit/67189f8ab84058409b4cfec716e0f8dffefe902a))

### Fixes
- count other cart lines on the same stock in a line's availability ([#113](https://github.com/xtr-dev/payload-ecommerce/issues/113)) ([c9b6d84](https://github.com/xtr-dev/payload-ecommerce/commit/c9b6d842cafe7c318bb1ea08bc14cc112ed6a5be))
- refuse a percentage coupon above 100 ([#110](https://github.com/xtr-dev/payload-ecommerce/issues/110)) ([ea96bcd](https://github.com/xtr-dev/payload-ecommerce/commit/ea96bcd23da5065e25799730134c4872b7953fec))

### Other
- **deps:** move @xtr-dev/payload-tx to ^0.3.0 ([#114](https://github.com/xtr-dev/payload-ecommerce/issues/114)) ([ed9a1c5](https://github.com/xtr-dev/payload-ecommerce/commit/ed9a1c59f60d65192014d16fe53851217713a182))
- stop the hidden-price check from matching a generated id ([#111](https://github.com/xtr-dev/payload-ecommerce/issues/111)) ([749f934](https://github.com/xtr-dev/payload-ecommerce/commit/749f9347c8b4514a31b93394486bfbd760603cd8))
- name the 0.11.0 section in the upgrade guide ([#109](https://github.com/xtr-dev/payload-ecommerce/issues/109)) ([97bdf75](https://github.com/xtr-dev/payload-ecommerce/commit/97bdf75cc61793177fd87179e8aa27dcf8ee9545))

## [0.11.1](https://github.com/xtr-dev/payload-ecommerce/compare/v0.11.0...v0.11.1) - 2026-12-16

### Fixes
- allow @xtr-dev/payload-billing 0.18 ([#108](https://github.com/xtr-dev/payload-ecommerce/issues/108)) ([e3f5f37](https://github.com/xtr-dev/payload-ecommerce/commit/e3f5f37e04253d648315d965cf8fe8e9ad0d77cd))

### Other
- pin the upgrade test to the v1 tag of the shared workflows ([#107](https://github.com/xtr-dev/payload-ecommerce/issues/107)) ([73b410e](https://github.com/xtr-dev/payload-ecommerce/commit/73b410e7d925bd238394198d5d728a3ef08de9ce))
- run the shared upgrade test ([#106](https://github.com/xtr-dev/payload-ecommerce/issues/106)) ([2ee122d](https://github.com/xtr-dev/payload-ecommerce/commit/2ee122d889499b4cd1bbe47e0453e9e83cf8f068))
- **deps-dev:** force mongodb 7.10.0 and bson 7.3.4 in the dev tree ([#105](https://github.com/xtr-dev/payload-ecommerce/issues/105)) ([11794a7](https://github.com/xtr-dev/payload-ecommerce/commit/11794a75dafa284bc12c3f61e15e6d76c556ed0a))
- **billing:** test against billing 0.17 and describe its access default ([#104](https://github.com/xtr-dev/payload-ecommerce/issues/104)) ([85a5e18](https://github.com/xtr-dev/payload-ecommerce/commit/85a5e1848667e6d3e791092c0f8646064d7ede0c))
- **billing:** say when a refund leaves a cancelled order cancelled ([#103](https://github.com/xtr-dev/payload-ecommerce/issues/103)) ([885f327](https://github.com/xtr-dev/payload-ecommerce/commit/885f327868c8b4e0d7c9817b537da9fd583e28e2))

## [0.11.0](https://github.com/xtr-dev/payload-ecommerce/compare/v0.10.0...v0.11.0) - 2026-12-15

### Features
- optional billing entry for payments and refunds ([#93](https://github.com/xtr-dev/payload-ecommerce/issues/93)) ([4b782e0](https://github.com/xtr-dev/payload-ecommerce/commit/4b782e0ffbc024e893621ca31c5246bba8403e2c))

### Fixes
- **billing:** show Refund order on a cancelled order that is still paid ([#101](https://github.com/xtr-dev/payload-ecommerce/issues/101)) ([241fac4](https://github.com/xtr-dev/payload-ecommerce/commit/241fac47cdbf2bee2b97d52c323e53323410dc9b))
- **billing:** close writes on order-linked payments and refunds through access ([#100](https://github.com/xtr-dev/payload-ecommerce/issues/100)) ([05fedc9](https://github.com/xtr-dev/payload-ecommerce/commit/05fedc99f2c763e20854987dadbd280836af8df4))
- **billing:** refuse untrusted refunds of payments that pay an order ([#99](https://github.com/xtr-dev/payload-ecommerce/issues/99)) ([aad2a95](https://github.com/xtr-dev/payload-ecommerce/commit/aad2a9594c0f045742ad833fdb915b38469cf5ef))
- **billing:** follow only the payment's order field, not its invoice ([#98](https://github.com/xtr-dev/payload-ecommerce/issues/98)) ([15dedd7](https://github.com/xtr-dev/payload-ecommerce/commit/15dedd736c0bc6bafce77c3ac88f47c9a665a249))
- **billing:** treat REST, GraphQL and admin-panel payment writes as untrusted ([#97](https://github.com/xtr-dev/payload-ecommerce/issues/97)) ([07c1f2c](https://github.com/xtr-dev/payload-ecommerce/commit/07c1f2cb3bc2aa0e75b5ad996d5508553de6f19b))
- **billing:** order races and access gaps found in review ([#96](https://github.com/xtr-dev/payload-ecommerce/issues/96)) ([84bee91](https://github.com/xtr-dev/payload-ecommerce/commit/84bee915f38ddd307a2279338dd914b042e0707e))

### Other
- **billing:** restrict reads and explain rights of billing staff ([#102](https://github.com/xtr-dev/payload-ecommerce/issues/102)) ([3e9185f](https://github.com/xtr-dev/payload-ecommerce/commit/3e9185f7eecf2395833afbd0d92111d070df7c99))
- point self-referencing links at the sections that hold the content ([#95](https://github.com/xtr-dev/payload-ecommerce/issues/95)) ([cf254b7](https://github.com/xtr-dev/payload-ecommerce/commit/cf254b7c4cd6cb42ae1d00aee8ee1f733837c858))
- plainer wording, shorter paragraphs, no contractions ([#94](https://github.com/xtr-dev/payload-ecommerce/issues/94)) ([b979314](https://github.com/xtr-dev/payload-ecommerce/commit/b979314dc980387f44a65061ca718c54dfa1b518))
- add a Works with section to the README ([#92](https://github.com/xtr-dev/payload-ecommerce/issues/92)) ([a2b82b8](https://github.com/xtr-dev/payload-ecommerce/commit/a2b82b863a3ba7bd2c1d35225f464ca08b3f73ff))
- link the Kiln live demo and move README detail into docs pages ([#91](https://github.com/xtr-dev/payload-ecommerce/issues/91)) ([49307d2](https://github.com/xtr-dev/payload-ecommerce/commit/49307d2635211e085ffb00e3fc9ed42a573bac18))

## [0.10.0](https://github.com/xtr-dev/payload-ecommerce/compare/v0.9.0...v0.10.0) - 2026-12-14

### Breaking
- require Node.js ^22.23.5, ^24.22.3 or >=26.13.1 ([#87](https://github.com/xtr-dev/payload-ecommerce/issues/87)) ([61c79f0](https://github.com/xtr-dev/payload-ecommerce/commit/61c79f095d6315bba735f41b6c7b00422f05aed7))

### Other
- name the 0.10.0 section in the upgrade guide ([#89](https://github.com/xtr-dev/payload-ecommerce/issues/89)) ([6843184](https://github.com/xtr-dev/payload-ecommerce/commit/684318469caf3b05c42a094316cf4255036ec513))
- **deps-dev:** move to vitest 5 and current test tools ([#88](https://github.com/xtr-dev/payload-ecommerce/issues/88)) ([218114a](https://github.com/xtr-dev/payload-ecommerce/commit/218114a180b9f6f97b90ffb4fa0040d57af187ac))
- **deps-dev:** Bump the development group across 1 directory with 8 updates ([#86](https://github.com/xtr-dev/payload-ecommerce/issues/86)) ([925651e](https://github.com/xtr-dev/payload-ecommerce/commit/925651e6c4a0c489288244eb894b986be8491e91))
- run CI on Node 22 and ignore majors that cannot land yet ([#85](https://github.com/xtr-dev/payload-ecommerce/issues/85)) ([f5a3f82](https://github.com/xtr-dev/payload-ecommerce/commit/f5a3f8284e967a4ca93b70f6ad79830807e86b81))
- **deps:** Bump the actions group across 1 directory with 4 updates ([#77](https://github.com/xtr-dev/payload-ecommerce/issues/77)) ([193d4b7](https://github.com/xtr-dev/payload-ecommerce/commit/193d4b7422409cf92da33c8c07939baa9730cfd8))
- **deps:** clear the open Dependabot alerts on development dependencies ([#78](https://github.com/xtr-dev/payload-ecommerce/issues/78)) ([426fa70](https://github.com/xtr-dev/payload-ecommerce/commit/426fa70f2ec187bc8dc09732c4fd1c20f6349028))
- draw the random parts of test data from node:crypto ([#76](https://github.com/xtr-dev/payload-ecommerce/issues/76)) ([2f4d16f](https://github.com/xtr-dev/payload-ecommerce/commit/2f4d16f9784c784d53e704d9ccde7c3f3ceb5a21))
- limit the PR workflow's token permissions and add a Dependabot configuration ([#75](https://github.com/xtr-dev/payload-ecommerce/issues/75)) ([4b74ff5](https://github.com/xtr-dev/payload-ecommerce/commit/4b74ff590e83d5a4c1cdae9b6530e1df5f43f474))

## [0.9.0](https://github.com/xtr-dev/payload-ecommerce/compare/v0.8.0...v0.9.0) - 2026-12-13

### Features
- add productSearchFields and search %, _ and \ as ordinary characters ([#73](https://github.com/xtr-dev/payload-ecommerce/issues/73)) ([36fcbf4](https://github.com/xtr-dev/payload-ecommerce/commit/36fcbf4c2508b7aec86b2598c2bf989476c7398d))

### Fixes
- answer reversed coupon dates with a validation error and ignore usageCount on create ([#72](https://github.com/xtr-dev/payload-ecommerce/issues/72)) ([9d5fae0](https://github.com/xtr-dev/payload-ecommerce/commit/9d5fae0e2f60703b6c2f0bc1444725e604b135d7))

## [0.8.0](https://github.com/xtr-dev/payload-ecommerce/compare/v0.7.0...v0.8.0) - 2026-12-12

### Breaking
- remove the createDeleteExpiredCartsTask export ([#68](https://github.com/xtr-dev/payload-ecommerce/issues/68)) ([f013f64](https://github.com/xtr-dev/payload-ecommerce/commit/f013f643744aafe37d3857db82e52a0f3cc91806))

### Features
- export the parameter types of the cart, order and inventory helpers ([#70](https://github.com/xtr-dev/payload-ecommerce/issues/70)) ([f64f67f](https://github.com/xtr-dev/payload-ecommerce/commit/f64f67ff3c00fb6746de1295dc9d071b43079bd9))

### Other
- name the 0.8.0 section in the upgrade guide ([#71](https://github.com/xtr-dev/payload-ecommerce/issues/71)) ([9041f1a](https://github.com/xtr-dev/payload-ecommerce/commit/9041f1aa747ed6a2ef9c07826f6dfba7734fb0d6))
- fail the pack check when the tarball holds a declaration map ([#69](https://github.com/xtr-dev/payload-ecommerce/issues/69)) ([7726ef5](https://github.com/xtr-dev/payload-ecommerce/commit/7726ef519ad5333be476a425b877f175e3e632b5))
- name the author xtr.dev without an email address ([#67](https://github.com/xtr-dev/payload-ecommerce/issues/67)) ([5fde1c4](https://github.com/xtr-dev/payload-ecommerce/commit/5fde1c4e1a2d2bd3b557f64fcd072351572a28a6))
- add knip and remove unused files, exports and devDependencies ([#66](https://github.com/xtr-dev/payload-ecommerce/issues/66)) ([9d838bf](https://github.com/xtr-dev/payload-ecommerce/commit/9d838bf4462c5cb2d56d44c707e3bd93cadf963a))
- correct README examples and claims against the code ([#65](https://github.com/xtr-dev/payload-ecommerce/issues/65)) ([dfe72a7](https://github.com/xtr-dev/payload-ecommerce/commit/dfe72a74734b91529b2b64d4760985ff033a66ea))

## [0.7.0](https://github.com/xtr-dev/payload-ecommerce/compare/v0.6.1...v0.7.0) - 2026-12-12

### Breaking
- search the product description through a plain-text copy on every database ([#63](https://github.com/xtr-dev/payload-ecommerce/issues/63)) ([3191e0f](https://github.com/xtr-dev/payload-ecommerce/commit/3191e0f9938efbbfba978e3571a6713690701e4f))
- refuse a cart or order line without a variant for a product that has variants ([#61](https://github.com/xtr-dev/payload-ecommerce/issues/61)) ([3c93ca0](https://github.com/xtr-dev/payload-ecommerce/commit/3c93ca0929525442e8ae5108bcd0ce1d997c70ac))

### Other
- name the 0.7.0 section in the upgrade guide ([#64](https://github.com/xtr-dev/payload-ecommerce/issues/64)) ([56b927b](https://github.com/xtr-dev/payload-ecommerce/commit/56b927be9a9704ba10ac3646ceb077a01874ef4e))
- type-check the integration tests in pnpm typecheck ([#62](https://github.com/xtr-dev/payload-ecommerce/issues/62)) ([ce8aaa1](https://github.com/xtr-dev/payload-ecommerce/commit/ce8aaa1a263e1009abcf9d0fee55c33987ddbb92))

## [0.6.1](https://github.com/xtr-dev/payload-ecommerce/compare/v0.6.0...v0.6.1) - 2026-12-12

### Fixes
- **dev:** product card asks for a variant instead of adding the bare product ([#59](https://github.com/xtr-dev/payload-ecommerce/issues/59)) ([7e268e6](https://github.com/xtr-dev/payload-ecommerce/commit/7e268e68d0af52d37d85e8cce2a45fc7418f5c76))
- **dev:** type-check the demo app and run the check in CI ([#58](https://github.com/xtr-dev/payload-ecommerce/issues/58)) ([ff0c6ac](https://github.com/xtr-dev/payload-ecommerce/commit/ff0c6acd1b473562a46a2550909aab01c8d0d576))
- retry MongoDB write conflicts in createOrderFromCart, six-digit order numbers ([#57](https://github.com/xtr-dev/payload-ecommerce/issues/57)) ([2540cec](https://github.com/xtr-dev/payload-ecommerce/commit/2540cec10dfafb1c341754678f6eabd4544c9073))

### Other
- name the 0.6.1 section in the upgrade guide ([#60](https://github.com/xtr-dev/payload-ecommerce/issues/60)) ([6422d37](https://github.com/xtr-dev/payload-ecommerce/commit/6422d373178a90fb8a912e22ae577097d2ce5e92))

## [0.6.0](https://github.com/xtr-dev/payload-ecommerce/compare/v0.5.0...v0.6.0) - 2026-12-11

### Breaking
- cart lines store the product's title, shown when the product is no longer for sale ([#55](https://github.com/xtr-dev/payload-ecommerce/issues/55)) ([33c6830](https://github.com/xtr-dev/payload-ecommerce/commit/33c683084e69074610edf131e3acdca41f824407))

### Features
- tell how many of a cart line can be ordered (maxQuantity) ([#54](https://github.com/xtr-dev/payload-ecommerce/issues/54)) ([1472169](https://github.com/xtr-dev/payload-ecommerce/commit/14721694b5410c02b5372ea4c0a8228a9323f833))

### Fixes
- **dev:** keep Tailwind out of the admin, seed Lexical descriptions and repair the demo storefront ([#52](https://github.com/xtr-dev/payload-ecommerce/issues/52)) ([5dce653](https://github.com/xtr-dev/payload-ecommerce/commit/5dce65352da2ae21ff776cff999ee24a9d376b8f))

### Other
- name the 0.6.0 section in the upgrade guide ([#56](https://github.com/xtr-dev/payload-ecommerce/issues/56)) ([1c02dc8](https://github.com/xtr-dev/payload-ecommerce/commit/1c02dc88d37abaddf6fa9a86c35e09fe70d102e4))
- link the docs badge to plugins.xtr.dev ([#53](https://github.com/xtr-dev/payload-ecommerce/issues/53)) ([01d0b8a](https://github.com/xtr-dev/payload-ecommerce/commit/01d0b8ae607010cf665371adcd76cf8af11bf0c0))
- name the package author xtr.dev ([#51](https://github.com/xtr-dev/payload-ecommerce/issues/51)) ([bc71481](https://github.com/xtr-dev/payload-ecommerce/commit/bc71481d288abf2786c14400c376c8e33caa84de))
- add the MIT LICENSE file, copyright xtr.dev ([#50](https://github.com/xtr-dev/payload-ecommerce/issues/50)) ([58a7f3d](https://github.com/xtr-dev/payload-ecommerce/commit/58a7f3d440c8c75fcbdd37c3db00ea76ab2230a8))

## [0.5.0](https://github.com/xtr-dev/payload-ecommerce/compare/v0.4.0...v0.5.0) - 2026-12-11

### Breaking
- cart helpers and validateCoupon return customer-safe results, with fullDocument for the documents ([#49](https://github.com/xtr-dev/payload-ecommerce/issues/49)) ([27c0ecc](https://github.com/xtr-dev/payload-ecommerce/commit/27c0eccc41dd68ae0d62c7e92adbd5488a8abc28))
- whole-number quantities with an allowFractionalQuantities option, and a variant's stock number always counts ([#47](https://github.com/xtr-dev/payload-ecommerce/issues/47)) ([eebe849](https://github.com/xtr-dev/payload-ecommerce/commit/eebe849aadc459392e1784b09a08ccb62571fa4d))
- getProducts and getProduct return active products only unless allowAnyStatus is true ([#46](https://github.com/xtr-dev/payload-ecommerce/issues/46)) ([7381745](https://github.com/xtr-dev/payload-ecommerce/commit/7381745a5cec7d57b6a0d6d06fc3ff5a9ec9214a))

### Fixes
- retry an order number collision, renew copied row ids, and keep cart documents out of the demo's responses ([#45](https://github.com/xtr-dev/payload-ecommerce/issues/45)) ([e3f6360](https://github.com/xtr-dev/payload-ecommerce/commit/e3f6360aa6be9dc7e78a7d90ed31fdb8734276dd))

### Other
- README logo, badges and screenshots ([#48](https://github.com/xtr-dev/payload-ecommerce/issues/48)) ([a5e1491](https://github.com/xtr-dev/payload-ecommerce/commit/a5e1491bf2b9401b2663232e222a6b8fd2096a50))
- README touch-ups from the confirming review ([#44](https://github.com/xtr-dev/payload-ecommerce/issues/44)) ([4208725](https://github.com/xtr-dev/payload-ecommerce/commit/4208725d37d7af88c443e11a7e156baaa5d6dc1c))

## [0.4.0](https://github.com/xtr-dev/payload-ecommerce/compare/v0.3.2...v0.4.0) - 2026-12-11

### Breaking
- createOrderFromCart claims the cart, so a second call for the same cart creates no second order ([#42](https://github.com/xtr-dev/payload-ecommerce/issues/42)) ([8890ccb](https://github.com/xtr-dev/payload-ecommerce/commit/8890ccb3b66e3e47f1623e5af04cd36500c7c8e7))
- order helpers return customer-facing fields only, and cart helpers can check the cart's owner ([#40](https://github.com/xtr-dev/payload-ecommerce/issues/40)) ([da3fd47](https://github.com/xtr-dev/payload-ecommerce/commit/da3fd47d0f0463389c6bf5c1da73a6cd5570b74d))
- createOrderFromCart rejects a subtotal that differs from the cart lines, and a discount is capped at the subtotal ([#38](https://github.com/xtr-dev/payload-ecommerce/issues/38)) ([7b6bdca](https://github.com/xtr-dev/payload-ecommerce/commit/7b6bdca146423842853519cc6c3c28376a498c15))

### Features
- use @xtr-dev/payload-tx for transaction handling and warn at startup when the database has no transactions ([#35](https://github.com/xtr-dev/payload-ecommerce/issues/35)) ([b9f847e](https://github.com/xtr-dev/payload-ecommerce/commit/b9f847e1f72f167c7f391b22077d961256ac3883))

### Fixes
- refuse cart and order lines for a variant the product does not have, and inactive products in carts and at checkout ([#37](https://github.com/xtr-dev/payload-ecommerce/issues/37)) ([c7bf552](https://github.com/xtr-dev/payload-ecommerce/commit/c7bf552a7bd710f61fde66a3b300d5b64abb33e5))

### Other
- name the upgrade notes for 0.4.0 ([#43](https://github.com/xtr-dev/payload-ecommerce/issues/43)) ([b706b39](https://github.com/xtr-dev/payload-ecommerce/commit/b706b3919e7c32afadb9449b9ddbb1697ef0e59e))
- make the README quick start safe for customer accounts, add concepts and a helper list ([#41](https://github.com/xtr-dev/payload-ecommerce/issues/41)) ([82ff019](https://github.com/xtr-dev/payload-ecommerce/commit/82ff019c8376f28fe0ac527c67f6483b61c95ec5))
- shorten the README, add a secure checkout example and move the reference tables to docs/ ([#39](https://github.com/xtr-dev/payload-ecommerce/issues/39)) ([e06b23a](https://github.com/xtr-dev/payload-ecommerce/commit/e06b23ad3512f92f4ff5abac1f30aae0fe075956))
- rewrite the README around a working quick start, with reference tables, payments and security sections ([#36](https://github.com/xtr-dev/payload-ecommerce/issues/36)) ([0f42930](https://github.com/xtr-dev/payload-ecommerce/commit/0f4293033080935212f2b3b3561c8de9dba82606))

## [0.3.2](https://github.com/xtr-dev/payload-ecommerce/compare/v0.3.1...v0.3.2) - 2026-12-11

### Fixes
- **atomic:** keep variant names and text ids inside their SQL literals, and a refused statement from ending its transaction ([#34](https://github.com/xtr-dev/payload-ecommerce/issues/34)) ([4e70302](https://github.com/xtr-dev/payload-ecommerce/commit/4e70302ac57b2bedad739f8f50145273f45d761d))

## [0.3.1](https://github.com/xtr-dev/payload-ecommerce/compare/v0.3.0...v0.3.1) - 2026-12-10

### Fixes
- product search no longer fails on Postgres ([#32](https://github.com/xtr-dev/payload-ecommerce/issues/32)) ([9079907](https://github.com/xtr-dev/payload-ecommerce/commit/9079907d6a0214d2bbdc63d3a0370705864ea107))

### Other
- run the integration tests on Postgres ([#33](https://github.com/xtr-dev/payload-ecommerce/issues/33)) ([15a9f2f](https://github.com/xtr-dev/payload-ecommerce/commit/15a9f2fb5645139e28f25765b45ad0a69172ad01))

## [0.3.0](https://github.com/xtr-dev/payload-ecommerce/compare/v0.2.0...v0.3.0) - 2026-11-28

### Breaking
- createOrderFromCart reads the order's fields from orderData only ([#29](https://github.com/xtr-dev/payload-ecommerce/issues/29)) ([3bafd89](https://github.com/xtr-dev/payload-ecommerce/commit/3bafd894a4627cd9c2cfc6a7c7f88e7beae2d7eb))
- say "Coupon has expired" for a coupon with status expired ([#28](https://github.com/xtr-dev/payload-ecommerce/issues/28)) ([2b26b75](https://github.com/xtr-dev/payload-ecommerce/commit/2b26b75bedded7e14b36af7c5fe0b688fae4277c))

### Features
- give every order an access token so a guest can reach their order ([#26](https://github.com/xtr-dev/payload-ecommerce/issues/26)) ([b1229bc](https://github.com/xtr-dev/payload-ecommerce/commit/b1229bcf32c1e6ba458771c30c2596126086452c))
- put a machine-readable cause on order rejections ([#25](https://github.com/xtr-dev/payload-ecommerce/issues/25)) ([474890a](https://github.com/xtr-dev/payload-ecommerce/commit/474890a1c17a9ccf1a0e4afeb21e03ed9d42bfe2))

### Fixes
- round cart subtotals and order line totals, and stop coupon saves from overwriting the usage count ([#27](https://github.com/xtr-dev/payload-ecommerce/issues/27)) ([6c31431](https://github.com/xtr-dev/payload-ecommerce/commit/6c31431846d46ef7f771b7e514b9e0f79c1b1804))

### Other
- cover the helpers and the demo's storefront routes, draw seed images locally, drop the template e2e spec ([#31](https://github.com/xtr-dev/payload-ecommerce/issues/31)) ([5b19c44](https://github.com/xtr-dev/payload-ecommerce/commit/5b19c44c8269d7966b5eaa6994e6e457326afbc8))
- describe what a database error does to a cancelled order's stock without transactions ([#30](https://github.com/xtr-dev/payload-ecommerce/issues/30)) ([cdb2c76](https://github.com/xtr-dev/payload-ecommerce/commit/cdb2c767aa1c5c46ae00bf500ebafb3c5ca354b5))

## [0.2.0](https://github.com/xtr-dev/payload-ecommerce/compare/v0.1.0...v0.2.0) - 2026-11-28

### Breaking
- type the helper results with the host's generated types ([#24](https://github.com/xtr-dev/payload-ecommerce/issues/24)) ([cfac910](https://github.com/xtr-dev/payload-ecommerce/commit/cfac91019cfa3ddf48c952ab63f3f26294681ee1))
- report why a coupon is refused, and refuse per-customer coupons for guests ([#23](https://github.com/xtr-dev/payload-ecommerce/issues/23)) ([675cdbe](https://github.com/xtr-dev/payload-ecommerce/commit/675cdbe2c2359726ca001403c57e0b803af873c6))

### Features
- export the server helpers as getEcommerce, deprecate useEcommerce ([#22](https://github.com/xtr-dev/payload-ecommerce/issues/22)) ([5b76337](https://github.com/xtr-dev/payload-ecommerce/commit/5b763370bc536214b212d20547fefc1c64a5efe7))

## [0.1.0] - 2026-11-27

### Breaking
- remove unimplemented options and exports, honour configured slugs everywhere ([#19](https://github.com/xtr-dev/payload-ecommerce/issues/19)) ([91a9a3a](https://github.com/xtr-dev/payload-ecommerce/commit/91a9a3a83a7abfe3f6bc62e005b1c3e49f813888))
- secure default access for all collections ([#18](https://github.com/xtr-dev/payload-ecommerce/issues/18)) ([9d456d8](https://github.com/xtr-dev/payload-ecommerce/commit/9d456d804258c359f1ddfe65ac7006b96b9353d6))
- fail the order when the calculateTax hook fails ([#15](https://github.com/xtr-dev/payload-ecommerce/issues/15)) ([751da52](https://github.com/xtr-dev/payload-ecommerce/commit/751da52c7a6c6db38e59e5429f0a39b30b98629b))
- identify cart lines by product and variant in updateCartItem ([#14](https://github.com/xtr-dev/payload-ecommerce/issues/14)) ([1c3b7de](https://github.com/xtr-dev/payload-ecommerce/commit/1c3b7defa9d59fb448c62d90b55e018c86f1348f))
- ignore expired carts, extend carts on activity and add expired-cart cleanup ([#10](https://github.com/xtr-dev/payload-ecommerce/issues/10)) ([2f1f13b](https://github.com/xtr-dev/payload-ecommerce/commit/2f1f13bb38812f8e9977e32bf73d8baa550cbc1f))
- check stock, make order side effects atomic and reverse them on cancel or refund ([#9](https://github.com/xtr-dev/payload-ecommerce/issues/9)) ([30a09fa](https://github.com/xtr-dev/payload-ecommerce/commit/30a09fae8bf6801f0b436067d460388547e8f040))
- apply coupons when an order is created, including free shipping ([#8](https://github.com/xtr-dev/payload-ecommerce/issues/8)) ([b691fb8](https://github.com/xtr-dev/payload-ecommerce/commit/b691fb87354ae9e4f24deba2c488f973e1864bb9))
- always compute the order total from its parts ([#6](https://github.com/xtr-dev/payload-ecommerce/issues/6)) ([363ffdc](https://github.com/xtr-dev/payload-ecommerce/commit/363ffdcbdf8f6abdb4c3e8421f670314a841f30d))

### Features
- develop on Payload 3.94 and Next 16, warn on the non-atomic fallback, allow a cart cleanup schedule ([#21](https://github.com/xtr-dev/payload-ecommerce/issues/21)) ([02e3801](https://github.com/xtr-dev/payload-ecommerce/commit/02e3801b049283c2ad505fdd9c32022a288661ac))
- round money, accept ids as text, relax addresses and add customerEmail for guest orders ([#20](https://github.com/xtr-dev/payload-ecommerce/issues/20)) ([4e2e7f9](https://github.com/xtr-dev/payload-ecommerce/commit/4e2e7f9249b1f8b568d065f6d6294429843ab9a0))
- generate unique product and category slugs from one shared helper ([#11](https://github.com/xtr-dev/payload-ecommerce/issues/11)) ([c684435](https://github.com/xtr-dev/payload-ecommerce/commit/c684435011041175fb2f6a2faff011eaea0c7162))

### Fixes
- restore an order's stock and coupon use once under simultaneous cancellations ([#16](https://github.com/xtr-dev/payload-ecommerce/issues/16)) ([00622aa](https://github.com/xtr-dev/payload-ecommerce/commit/00622aae22fd4973f52b9f33d85a8db4170cb909))
- price cart and order lines with the variant's own price ([#13](https://github.com/xtr-dev/payload-ecommerce/issues/13)) ([97cceac](https://github.com/xtr-dev/payload-ecommerce/commit/97cceac029c325337fa33dd5a1a4bc1f6ad43406))
- recalculate order tax only when a tax input changes ([#7](https://github.com/xtr-dev/payload-ecommerce/issues/7)) ([9bb7bd7](https://github.com/xtr-dev/payload-ecommerce/commit/9bb7bd7523d3d277deea8bfd7def80e93872c2e7))
- handle numeric document ids in order, cart and coupon logic ([#5](https://github.com/xtr-dev/payload-ecommerce/issues/5)) ([0834eaf](https://github.com/xtr-dev/payload-ecommerce/commit/0834eaf88cc29353edd582f9b513274f8a51d530))

### Other
- run the integration tests against MongoDB as well as SQLite ([#17](https://github.com/xtr-dev/payload-ecommerce/issues/17)) ([ec6a8b0](https://github.com/xtr-dev/payload-ecommerce/commit/ec6a8b06a09b7e056164aad1e97a46a039923f8d))
- describe what the plugin does and mark what is not implemented ([#12](https://github.com/xtr-dev/payload-ecommerce/issues/12)) ([90c5de7](https://github.com/xtr-dev/payload-ecommerce/commit/90c5de7024654fb37c57472a826e81dbf523c3cf))
- align workflows with the other plugin repos ([#4](https://github.com/xtr-dev/payload-ecommerce/issues/4)) ([ae79c82](https://github.com/xtr-dev/payload-ecommerce/commit/ae79c8218c20cf63568842f2bbfc9999aa2e6468))
- replace the pre-release warning with a v0.x note ([#3](https://github.com/xtr-dev/payload-ecommerce/issues/3)) ([50fae35](https://github.com/xtr-dev/payload-ecommerce/commit/50fae356a2c1533b745cbdcf2c465d7143b3de36))
