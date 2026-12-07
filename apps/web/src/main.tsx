import "./top-level";
import { Badge, Button, Callout, Card, DropdownMenu, Flex, Grid, Heading, Select, Text, TextField, Theme } from "@radix-ui/themes";
import { lazy, Suspense, useCallback, useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import { localBrowserTests, type Network } from "./network";
import { marketTitle, matchesMarketSearch } from "./lib/market-title";
import { isMarketView, navigate, useRoute } from "./lib/routes";
import { discoveryFor } from "./lib/discovery-data";
import { useRead } from "./lib/hooks/use-read";
import { percent, statusAt } from "./units";
import "@radix-ui/themes/tokens/colors/gray.css";
import "@radix-ui/themes/tokens/colors/slate.css";
import "@radix-ui/themes/tokens/colors/indigo.css";
import "@radix-ui/themes/tokens/colors/green.css";
import "@radix-ui/themes/tokens/colors/red.css";
import "@radix-ui/themes/tokens/base.css";
import "virtual:radix-discovery.css";
import "./layout.css";

const WorkspaceApp = lazy(() => import("./workspace-app"));

function App() {
  const [network, setNetwork] = useState<Network>(localBrowserTests ? "localnet" : "devnet");
  const [workspace, setWorkspace] = useState(false);
  const [panel, setPanel] = useState<"wallet" | "faucet" | "asset" | null>(null);
  const [revision, setRevision] = useState(0);
  const refresh = useCallback(() => setRevision((value) => value + 1), []);
  const route = useRoute();
  const browse = route.name === "Markets" || route.name === "History";
  const [loadedRoute, setLoadedRoute] = useState(false);
  const marketPicker = browse || (isMarketView(route.name) && !route.market);
  const service = useMemo(() => discoveryFor(network), [network]);
  const genesis = useRead(workspace || !browse ? null : service, "genesis", 0, service.verify);
  const listingRead = useRead(!genesis?.data && (marketPicker || route.name === "Portfolio") ? service : null,
    "listing", revision, service.list);
  const clock = useRead(marketPicker && !genesis?.data ? service : null,
    "clock", revision, service.clock, 15_000);
  const [search, setSearch] = useState("");
  if (!browse && !loadedRoute) setLoadedRoute(true);
  const history = route.name === "History" || ("otherMarkets" in route && route.otherMarkets);
  const pickerPath = route.name === "Convert" ? "/convert" : route.name === "Liquidity" ? "/liquidity"
    : route.name === "Inspect" ? "/inspect" : null;
  const now = clock?.data;
  const groups = now === undefined ? undefined : listingRead?.data?.filter((group) => (statusAt(group, now) !== "Open") === history && matchesMarketSearch(group, search))
    .sort((a, b) => a.expiry < b.expiry ? -1 : a.expiry > b.expiry ? 1 : 0);
  const listing = (verified: boolean) => <Flex direction="column" gap="5">
    <Heading as="h1" size="8">{pickerPath ? route.name : "Markets"}</Heading>
    <Flex gap="3" wrap="wrap">
      <TextField.Root type="search" aria-label="Search markets" placeholder="Search" value={search} onChange={(e) => setSearch(e.currentTarget.value)} />
      <Select.Root value={history ? "history" : "open"} onValueChange={(value) =>
        navigate(pickerPath ? pickerPath + (value === "history" ? "?status=other" : "") : value === "history" ? "/markets/history" : "/")}>
        <Select.Trigger aria-label="Market status" /><Select.Content>
          <Select.Item value="open">Open</Select.Item><Select.Item value="history">Other</Select.Item>
        </Select.Content>
      </Select.Root>
    </Flex>
    {verified && (listingRead?.stale || clock?.stale) && <Text size="2" color="gray" role="status">Reconnecting…</Text>}
    {!verified || !groups || now === undefined ? <Grid className="market-grid" gap="3" role="status" aria-label="Loading…">
      {[0, 1, 2].map((index) => <Card className="market-placeholder" key={index} aria-hidden="true" />)}
    </Grid> : !groups.length ? <Text color="gray" role="status">No markets</Text> :
      <Grid className="market-grid" gap="3">{groups.map((group) =>
        <Card key={group.address} asChild><a className="market-link"
          href={pickerPath ? `#${pickerPath}?market=${group.address}` : "#/markets/" + group.address}>
          <Flex direction="column" gap="3" p="2">
            {history && <Flex><Badge variant="soft" color="gray" highContrast>{statusAt(group, now)}</Badge></Flex>}
            <Heading as="h2" size="4">{marketTitle(group)}</Heading>
            {group.above && <Text color="gray" size="2">Above {percent(group.above)}</Text>}
          </Flex>
        </a></Card>)}</Grid>}
  </Flex>;
  function open(next: typeof panel) {
    setPanel(next);
    setWorkspace(true);
  }
  const shell = <>
    <header className="topbar"><Flex className="frame" align="center" justify="between" wrap="wrap" gap="2" py="3">
      <Flex align="center" gap="2">
        <Text size="5" weight="bold" asChild><a className="brand" href="#/" aria-label="Sors markets">Sors</a></Text>
        <Badge color="gray" variant="soft">{network === "devnet" ? "Solana Devnet" : "Localnet"}</Badge>
      </Flex>
      <Flex gap="2" align="center">
        <Button onClick={() => open("wallet")}>Connect wallet</Button>
        <DropdownMenu.Root modal={false}>
          <DropdownMenu.Trigger><Button color="gray" variant="soft" aria-label="Navigation">⋯</Button></DropdownMenu.Trigger>
          <DropdownMenu.Content align="end" highContrast>
            <DropdownMenu.Item asChild><a href="#/portfolio">Portfolio</a></DropdownMenu.Item>
            <DropdownMenu.Item asChild><a href="#/markets/new">Create market</a></DropdownMenu.Item>
            <DropdownMenu.Separator />
            <DropdownMenu.Item onSelect={() => open("faucet")}>Get tUSDC</DropdownMenu.Item>
            <DropdownMenu.Item onSelect={() => open("asset")}>About tUSDC</DropdownMenu.Item>
            {localBrowserTests && <DropdownMenu.Item onSelect={() => setNetwork(network === "localnet" ? "devnet" : "localnet")}>
              Switch to {network === "localnet" ? "Devnet" : "Localnet"}
            </DropdownMenu.Item>}
          </DropdownMenu.Content>
        </DropdownMenu.Root>
      </Flex>
    </Flex></header>
    <main className="frame page" tabIndex={-1}>{genesis?.data
      ? <Callout.Root color="red" role="alert"><Callout.Text>{genesis.data}</Callout.Text></Callout.Root>
      : marketPicker ? listing(browse && genesis?.data === "") : <Text role="status">Loading…</Text>}</main>
  </>;
  return <Theme appearance="light" accentColor="indigo" grayColor="slate">
    {workspace || loadedRoute ? <Suspense fallback={shell}><WorkspaceApp network={network} setNetwork={setNetwork}
      listing={listing(true)} listings={listingRead?.data} onRefresh={refresh} panel={panel} /></Suspense> : shell}
  </Theme>;
}

createRoot(document.getElementById("root")!).render(<App />);
