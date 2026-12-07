import { Avatar, Button, Checkbox, Dialog, DropdownMenu, Flex, Heading, Text } from "@radix-ui/themes";
import { SorsAddresses } from "@sors/sdk";
import { lazy, Suspense, useLayoutEffect, useMemo, useRef, useState } from "react";
import { clusterFor, localBrowserTests, type Network } from "./network";
import { actionNames } from "./lib/action-names";
import { isMarketView, marketPath, navigate, useRoute } from "./lib/routes";
import { ReceiptProvider } from "./lib/receipt-provider";
import { useWorkspace, WorkspaceProvider } from "./lib/workspace";
import { walletIcon } from "./lib/wallet-adapter";
import { amount, format, statusAt } from "./units";
import { Facts, Field, Form, NetworkBadge, Problem, ReceiptStatus, Review } from "./ui";
import type { Action, Group } from "./protocol";
import type { ReactNode } from "react";
import type { Listing } from "./lib/discovery-account";
import "virtual:radix-workspace.css";

const CreateMarket = lazy(() => import("./create").then(({ CreateMarket }) => ({ default: CreateMarket })));
const Market = lazy(() => import("./market").then(({ Market }) => ({ default: Market })));
const Portfolio = lazy(() => import("./portfolio").then(({ Portfolio }) => ({ default: Portfolio })));

export type RequestAction = (action: Action, options?: { group?: Group; mask?: number; facts?: [string, React.ReactNode][]; focus?: HTMLElement }) => void;

export default function WorkspaceApp({ network, setNetwork, listing, listings, onRefresh, panel }: {
  network: Network; setNetwork: (value: Network) => void; listing: ReactNode; listings?: Listing[];
  onRefresh: () => void; panel: "wallet" | "faucet" | "asset" | null;
}) {
  const cluster = useMemo(() => clusterFor(network), [network]);
  const route = useRoute();
  const initialPanel = useRef(panel);
  useLayoutEffect(() => { initialPanel.current = null; }, []);
  return <ReceiptProvider><WorkspaceProvider key={network} cluster={cluster} market={route.market} onRefresh={onRefresh}>
    <Workspace key={JSON.stringify(route)} route={route} setNetwork={setNetwork} listing={listing} listings={listings} panel={initialPanel.current} />
  </WorkspaceProvider></ReceiptProvider>;
}

function Workspace({ route, setNetwork, listing, listings, panel }: {
  route: ReturnType<typeof useRoute>; setNetwork: (value: Network) => void; listing: ReactNode; listings?: Listing[];
  panel: "wallet" | "faucet" | "asset" | null;
}) {
  const { session, cluster, network, protocol, wallet, walletKey, detail, detailRead, clockRead, clock, busy, start, revision } = useWorkspace();
  const [walletOpen, setWalletOpen] = useState(panel === "wallet");
  const [assetOpen, setAssetOpen] = useState(panel === "asset");
  const [faucetOpen, setFaucetOpen] = useState(panel === "faucet");
  const [draft, setDraft] = useState<{ action: Action; options: Parameters<RequestAction>[1]; generation: number; focus: HTMLElement | null; revision: number }>();
  const [reviewOpen, setReviewOpen] = useState(false);
  const [reviewError, setReviewError] = useState("");
  const [acknowledgedExit, setAcknowledgedExit] = useState(false);
  const zeroMinimumExit = draft?.action.kind === "lpExit" && draft.action.minimum === 0n;
  const freshGroup = detail?.group.address.toBase58() === route.market && detail?.walletKey === walletKey ? detail.group : null;
  const lastPublicGroup = useRef<Group | null>(null);
  useLayoutEffect(() => {
    if (freshGroup) lastPublicGroup.current = { ...freshGroup, inventory: null };
  }, [freshGroup]);
  const groupUnavailable = network.error || (detailRead?.data && "unavailable" in detailRead.data);
  const group = network.verified && !groupUnavailable && (freshGroup ?? lastPublicGroup.current);
  const disabled = !wallet || !network.verified || busy;
  const stale = Boolean(clockRead?.stale || detailRead?.stale || detail?.revision !== revision);
  const request: RequestAction = (action, options) => {
    if (disabled || (options?.group && stale)) return;
    setReviewError("");
    setAcknowledgedExit(false);
    setDraft({ action, options, generation: session.sessionGeneration(), revision,
      focus: options?.focus ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null) });
    setReviewOpen(true);
  };
  function approve() {
    if (!draft || disabled || (zeroMinimumExit && !acknowledgedExit)) return;
    if (draft.generation !== session.sessionGeneration()) { setReviewError("Wallet changed. Review again."); return; }
    if (draft.options?.group && (stale || draft.revision !== revision)) { setReviewError("Market data changed. Return and review again."); return; }
    const { action, options } = draft;
    if (start({ action, group: options?.group, wrapperMask: options?.mask }, async (confirmed) => {
      if (confirmed && action.kind === "initializeGroup" && protocol && wallet) {
        navigate(marketPath(await protocol.groupAddress(wallet, action.params.id)));
      }
    }) !== undefined) setReviewOpen(false);
  }
  const shortAddress = session.address && session.address.slice(0, 4) + "…" + session.address.slice(-4);
  const explorerMint = network.connection ? new SorsAddresses(network.connection.programId).testMint().address.toBase58() : null;
  return <>
    <header className="topbar"><Flex className="frame" align="center" justify="between" wrap="wrap" gap="2" py="3">
      <Flex align="center" gap="2"><Text size="5" weight="bold" asChild><a className="brand" href="#/" aria-label="Sors markets">Sors</a></Text><NetworkBadge /></Flex>
      <Flex gap="2" align="center">
        <Dialog.Root open={walletOpen} onOpenChange={setWalletOpen}>
          <Dialog.Trigger><Button size="2" variant={shortAddress ? "soft" : "solid"} aria-label={shortAddress ? `${shortAddress}: Open wallet details` : undefined}>{shortAddress || "Connect wallet"}</Button></Dialog.Trigger>
          <Dialog.Content maxWidth="420px" aria-describedby={undefined}>
            <Dialog.Title mb="2">{session.address ? "Wallet" : "Connect wallet"}</Dialog.Title>
            <Flex direction="column" gap="3">
              <Flex><NetworkBadge /></Flex>
              {session.address ? <>
                <Text size="2" className="break-text">{session.address}</Text>
                <Button onClick={() => void session.disconnect()}>Disconnect wallet</Button>
              </> : session.wallets.length ? session.wallets.map((item) => <Button key={item.name} variant="soft" disabled={session.connecting}
                onClick={() => void session.connect(item).then((connected) => { if (connected) setWalletOpen(false); })}>
                <Avatar size="1" src={walletIcon(item.icon)} fallback={item.name.slice(0, 1).toUpperCase() || "W"} />{item.name}
              </Button>) : <Text size="2">No compatible wallet</Text>}
              {session.error && <Problem>{session.error}</Problem>}
              <Dialog.Close><Button variant="soft" color="gray">Close</Button></Dialog.Close>
            </Flex>
          </Dialog.Content>
        </Dialog.Root>
        <DropdownMenu.Root modal={false}>
          <DropdownMenu.Trigger><Button color="gray" variant="soft" aria-label="Navigation" data-navigation>⋯</Button></DropdownMenu.Trigger>
          <DropdownMenu.Content align="end" highContrast onCloseAutoFocus={(event) => {
            if (assetOpen || faucetOpen) event.preventDefault();
          }}>
            <DropdownMenu.Item asChild><a href="#/portfolio">Portfolio</a></DropdownMenu.Item>
            <DropdownMenu.Item asChild><a href="#/markets/new">Create market</a></DropdownMenu.Item>
            <DropdownMenu.Separator />
            <DropdownMenu.Item onSelect={() => setFaucetOpen(true)}>Get tUSDC</DropdownMenu.Item>
            <DropdownMenu.Item onSelect={() => setAssetOpen(true)}>About tUSDC</DropdownMenu.Item>
            {localBrowserTests && <DropdownMenu.Item disabled={busy} onSelect={() => setNetwork(cluster.name === "localnet" ? "devnet" : "localnet")}>
              Switch to {cluster.name === "localnet" ? "Devnet" : "Localnet"}
            </DropdownMenu.Item>}
          </DropdownMenu.Content>
        </DropdownMenu.Root>
      </Flex>
    </Flex></header>
    <Dialog.Root open={assetOpen} onOpenChange={setAssetOpen}>
      <Dialog.Content maxWidth="420px" onCloseAutoFocus={focusNavigation}>
        <Dialog.Title mb="2">About tUSDC</Dialog.Title>
        <Flex mb="3"><NetworkBadge /></Flex>
        <Dialog.Description mb="4">Sors-controlled test token from the program faucet. Not Circle USDC. No monetary value.</Dialog.Description>
        <Facts rows={[["Mint", explorerMint ?? "Unavailable"]]} />
        <Flex mt="4" justify="end"><Dialog.Close><Button variant="soft" color="gray">Close</Button></Dialog.Close></Flex>
      </Dialog.Content>
    </Dialog.Root>
    <Dialog.Root open={faucetOpen} onOpenChange={setFaucetOpen}>
      <Dialog.Content maxWidth="420px" onCloseAutoFocus={focusNavigation}>
        <Dialog.Title>Get tUSDC</Dialog.Title>
        <Dialog.Description mb="4"><NetworkBadge /></Dialog.Description>
        <Faucet disabled={disabled} request={(action) => {
          setFaucetOpen(false);
          request(action, { focus: document.querySelector<HTMLElement>("[data-navigation]") ?? undefined });
        }} />
        <Flex mt="4" justify="end"><Dialog.Close><Button variant="soft" color="gray">Close</Button></Dialog.Close></Flex>
      </Dialog.Content>
    </Dialog.Root>
    <main className="frame page" tabIndex={-1}>
      <Flex direction="column" gap="4">
        {network.error && <Problem>{network.error}</Problem>}
        <ReceiptStatus />
        {!network.error && (route.name === "Markets" || route.name === "History") &&
          (network.verified ? listing : <Text role="status">Loading…</Text>)}
        <Suspense fallback={<Text role="status">Loading…</Text>}>
          {route.name === "Portfolio" && <Portfolio listings={network.verified ? listings : undefined} />}
          {route.name === "Create market" && <CreateMarket disabled={disabled} request={request} />}
          {isMarketView(route.name) && (group && protocol
          ? <Market group={group} protocol={protocol} phase={statusAt(group, clock ?? group.expiry - 1n)}
              disabled={disabled || !freshGroup || stale || clock === null} request={request} connect={() => setWalletOpen(true)}
              initialMask={"initialMask" in route ? route.initialMask : undefined} trade={"trade" in route ? route.trade : undefined}
              section={route.name} />
          : route.market ? <Text role="status">{detailRead?.data && "unavailable" in detailRead.data ? detailRead.data.unavailable : "Loading…"}</Text>
            : !network.error && (network.verified ? listing : <Text role="status">Loading…</Text>))}
        </Suspense>
        {!["Markets", "History", "Market", "Portfolio", "Create market", "Liquidity", "Convert", "Inspect"].includes(route.name) && <Heading as="h1">Page not found</Heading>}
      </Flex>
    </main>
    {draft && <Review open={reviewOpen} onOpenChange={setReviewOpen} title={actionNames[draft.action.kind]}
      approve={approve} disabled={disabled || Boolean(reviewError) || (zeroMinimumExit && !acknowledgedExit)} returnFocus={draft.focus}>
      <Facts rows={draft.options?.facts ?? actionFacts(draft.action)} />
      {zeroMinimumExit && <Text as="label" size="2">
        <Flex as="span" align="start" gap="2">
          <Checkbox checked={acknowledgedExit} onCheckedChange={(checked) => setAcknowledgedExit(checked === true)} />
          <span>I understand my shares may burn without a payout.</span>
        </Flex>
      </Text>}
      {reviewError && <Problem>{reviewError}</Problem>}
    </Review>}
  </>;
}

function focusNavigation(event: Event) {
  if (document.querySelector("[role=dialog]")) return;
  event.preventDefault();
  document.querySelector<HTMLElement>("[data-navigation]")?.focus();
}

function actionFacts(action: Action): [string, React.ReactNode][] {
  const rows: [string, React.ReactNode][] = [];
  if ("amount" in action) rows.push(["Quantity", format(action.amount)]);
  if ("shares" in action) rows.push(["Shares", format(action.shares)]);
  if ("minimum" in action) rows.push(["Minimum receipt", format(action.minimum) + " tUSDC"]);
  if ("index" in action) rows.push(["Interval", action.index + 1]);
  return rows;
}

function Faucet({ disabled, request }: { disabled: boolean; request: RequestAction }) {
  const { cluster, configured, collateral, session } = useWorkspace();
  if (!session.address) return <Text size="2">Wallet required</Text>;
  if (configured === false) return cluster.name === "localnet"
    ? <Button disabled={disabled} onClick={() => request({ kind: "initializeConfig" })}>Initialize deployment</Button>
    : <Problem>Faucet unavailable.</Problem>;
  return <Form label="Review request" disabled={disabled || !configured} submit={(data) => request({ kind: "faucet", amount: amount(String(data.get("quantity"))) })}>
    <Facts rows={[["Balance", collateral === null ? "—" : format(collateral) + " tUSDC"]]} />
    <Field name="quantity" label="tUSDC quantity (up to 1,000)" initial="10" />
  </Form>;
}
