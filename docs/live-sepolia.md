# Live on Ethereum Sepolia

Deployed 5 Dec 2026 from a testnet-only wallet (`0xA9B480C2694aa3F16cd109FCD2C91aCbf3BC689F`).
Addresses: [deployments/11155111.json](../deployments/11155111.json).

| Contract | Address |
|---|---|
| HookWatch router (Sourcify exact match) | [0x4d8Cec2Cb392CcE18bb3322461e7F42102F7b732](https://sepolia.etherscan.io/address/0x4d8Cec2Cb392CcE18bb3322461e7F42102F7b732) |
| Disclosed-fee hook (honest, 0.30%) | [0xFe0f9f28128bFcbb1f4E3da46A68Faa510490044](https://sepolia.etherscan.io/address/0xFe0f9f28128bFcbb1f4E3da46A68Faa510490044) |
| Planted quote-dodging hook (18% hidden take) | [0x191339C561F3cd9e05e71C235859467F3d544044](https://sepolia.etherscan.io/address/0x191339C561F3cd9e05e71C235859467F3d544044) |

## Agent run (`cd agents && HOOKWATCH_KEY_FILE=… bun src/demo.ts --live`)

- Canary, Report mode, disclosed-fee hook: quote = settled, clean. [tx](https://sepolia.etherscan.io/tx/0x818fdd04c8b3b94bda88ebceb00c9ed56af6d0eda8553802cb725e3eb0ceb8e0)
- Canary, Report mode, planted hook: 17.99% short, **ShortfallProof #1 on chain**. [tx](https://sepolia.etherscan.io/tx/0xf1c07d972e642465a0dc7e95175a6ee086be0501cba6067579f95a8219ccde37) (first run: proof #0, [tx](https://sepolia.etherscan.io/tx/0x6ca207489fdb726d4f3a9e04faceea3bac98077144e28be00ffb18e29eab62d1))
- Trader, Protect mode: refused the flagged hook, swapped 1 hwUSD through the best clean route, settled exactly as quoted. [tx](https://sepolia.etherscan.io/tx/0xadc54b4616dc46b9459699c7e959f9e20c04da873475ca6c7eada90549e08a09)
- Estimated loss avoided: 0.179 hwETH (quote × worst gap; an estimate, not money saved).
