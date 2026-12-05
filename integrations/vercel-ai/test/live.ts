/** True when the public Sepolia RPC answers; tests skip instead of failing offline. */
export async function sepoliaOnline(): Promise<boolean> {
  try {
    const response = await fetch(process.env.HOOKWATCH_RPC_URL ?? "https://ethereum-sepolia-rpc.publicnode.com", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }),
      signal: AbortSignal.timeout(8_000),
    });
    return response.ok;
  } catch {
    return false;
  }
}
