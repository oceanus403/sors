import { Badge, Button, Card, Flex, Grid, Heading, RadioGroup, Separator, Tabs, Text, TextField } from "@radix-ui/themes";
import { allMask, maskIndices } from "@sors/sdk";
import { useLayoutEffect, useReducer, useRef, useState } from "react";
import { useTradeQuote } from "./lib/hooks/use-trade-quote";
import { useWrapperQuery } from "./lib/hooks/use-market-queries";
import { inspectMarket } from "./lib/inspect";
import { marketRiskRows } from "./lib/market-risk";
import { marketExpiry, marketTitle } from "./lib/market-title";
import { initialOutcomeSelection, outcomeMask, outcomeSelectionReducer, selectedIntervalDescription } from "./lib/outcome-selection";
import { buyCollateralStatus, previewTrade } from "./lib/queries";
import { loadScenarioBackup } from "./lib/scenario-backup";
import { useWorkspace } from "./lib/workspace";
import type { TradeEntry } from "./lib/order-sheet";
import type { RequestAction } from "./workspace-app";
import type { Group, Protocol, Status } from "./protocol";
import { readScenarioFixture } from "./scenario-file";
import { amount, exact, format, intervals, percent, strikePrice } from "./units";
import { Facts, Field, Form, Problem, settlementDisclosure } from "./ui";

type Props = { group: Group; protocol: Protocol; disabled: boolean; request: RequestAction; connect: () => void };

export function Market({ group, protocol, phase, disabled, request, connect, initialMask, trade, section }: Props & {
  phase: Status; initialMask?: number; trade?: TradeEntry; section: string;
}) {
  const [selection, select] = useReducer(outcomeSelectionReducer, trade?.atom ?? null, (atom) => ({
    ...initialOutcomeSelection(group.strikes.length + 1, atom, initialMask), direction: trade?.direction ?? "buy",
  }));
  const [quantity, setQuantity] = useState("1");
  const [slippage, setSlippage] = useState("1%");
  const mask = outcomeMask(selection.selectedAtoms);
  const names = intervals(group.strikes, group.label);
  const whole = allMask(names.length);
  const open = phase === "Open";
  const expiry = marketExpiry(group.expiry);
  const shownExpiry = expiry && new Intl.DateTimeFormat("en-US", {
    timeZone: "UTC", dateStyle: "medium", timeStyle: "short",
  }).format(expiry) + " UTC";
  const run: RequestAction = (action, options) => request(action, { group, ...options });
  const canSettle = phase === "Frozen" || phase === "Resolved";
  const canConvert = open || canSettle;
  const showConvert = canConvert || section === "Convert";
  const defaultTab = section === "Convert" ? "convert" : section === "Liquidity" ? "liquidity"
    : section === "Inspect" ? "details" : phase === "Funding" ? "liquidity" : phase === "Frozen" ? "settle" : "ranges";
  return <Flex direction="column" gap="5">
    <Flex direction="column" gap="3">
      <Flex align="center" gap="3" wrap="wrap">
        <Badge color={open ? "green" : "gray"} highContrast>{phase}</Badge>
        {shownExpiry && <Text size="2" color="gray">{shownExpiry}</Text>}
      </Flex>
      <Heading as="h1" size={{ initial: "7", sm: "8" }}>{marketTitle(group, undefined, "undated")}</Heading>
    </Flex>
    <Tabs.Root defaultValue={defaultTab} className="full">
      <Tabs.List className="market-tabs" aria-label="Market sections">
        <Tabs.Trigger value="ranges">Ranges</Tabs.Trigger>
        {showConvert && <Tabs.Trigger value="convert">Convert</Tabs.Trigger>}
        <Tabs.Trigger value="liquidity">Liquidity</Tabs.Trigger>
        {canSettle && <Tabs.Trigger value="settle">Settle</Tabs.Trigger>}
        <Tabs.Trigger value="details">Details</Tabs.Trigger>
      </Tabs.List>
      <Tabs.Content value="ranges">
        <Grid className="market-layout" gap={{ initial: "4", sm: "5" }} pt="4">
            <Card className="range-list">
              <Flex direction="column" gap="3" p={{ initial: "1", sm: "2" }}>
                <Flex direction="column" gap="2" aria-label="Price ranges" role="group">
                  {names.map((name, index) => open ? <Button key={name} type="button" className="range-row" size="3"
                    aria-pressed={selection.selectedAtoms.has(index)} color={selection.selectedAtoms.has(index) ? undefined : "gray"}
                    variant={selection.selectedAtoms.has(index) ? "soft" : "outline"}
                    onClick={() => select({ type: "toggle", atom: index })}>
                    <span>{name}</span><strong title={exact(group.prices[index])}>{percent(group.prices[index])}</strong>
                  </Button> : <Flex key={name} justify="between" gap="3" py="2"><Text size="2">{name}</Text>
                    {phase === "Resolved" && group.winner === index && <Badge color="green" highContrast>Winner</Badge>}</Flex>)}
                </Flex>
              </Flex>
            </Card>
          {open && mask !== 0 && mask !== whole && <Trade group={group} mask={mask} side={selection.direction} protocol={protocol}
            {...{ quantity, setQuantity, slippage, setSlippage }}
            direction={(direction) => select({ type: "direction", direction })} request={run} disabled={disabled} connect={connect} />}
          {open && mask === whole && <Flex className="trade-ticket">
            <Button asChild variant="soft"><a href={`#/convert?market=${group.address.toBase58()}&mask=${whole}`}>Convert whole set</a></Button>
          </Flex>}
          <Flex direction="column" gap="2" className="market-rules"><Rules /></Flex>
        </Grid>
      </Tabs.Content>
      {canConvert && <Tabs.Content value="convert"><Section>
        {open && <><Quantity kind="split" label="Split" disabled={disabled} request={run} />
          <Quantity kind="merge" label="Merge" disabled={disabled} request={run} /><Separator size="4" /></>}
        {names.length > 2 && <Flex gap="2" wrap="wrap">{names.map((name, index) => <Button key={name} variant={selection.selectedAtoms.has(index) ? "solid" : "soft"}
          aria-pressed={selection.selectedAtoms.has(index)} onClick={() => select({ type: "toggle", atom: index })}>{name}</Button>)}</Flex>}
        {selection.selectedAtoms.size >= 2 && mask !== whole &&
          <WrapperPanel key={mask} {...{ group, protocol, mask, disabled, open, names }} request={run} />}
      </Section></Tabs.Content>}
      {showConvert && !canConvert && <Tabs.Content value="convert"><Section>
        <Text size="2">Conversion unavailable</Text>
      </Section></Tabs.Content>}
      <Tabs.Content value="liquidity"><Liquidity {...{ group, protocol, disabled, phase, names }} request={run} /></Tabs.Content>
      {canSettle && <Tabs.Content value="settle"><Settlement {...{ group, protocol, disabled, phase, names }} request={run} /></Tabs.Content>}
      <Tabs.Content value="details"><Details group={group} phase={phase} /></Tabs.Content>
    </Tabs.Root>
  </Flex>;
}

function Rules() {
  return <><Heading as="h2" size="3">Rules</Heading><Text as="p" m="0" size="2" color="gray">{settlementDisclosure}</Text></>;
}

function Trade({ group, mask, side, direction, protocol, request, disabled, connect,
  quantity, setQuantity, slippage, setSlippage }: Props & {
  mask: number; side: "buy" | "sell"; direction: (side: "buy" | "sell") => void;
  quantity: string; setQuantity: (value: string) => void; slippage: string; setSlippage: (value: string) => void;
}) {
  const { wallet, session } = useWorkspace();
  const [preparing, setPreparing] = useState(false);
  const [reviewError, setReviewError] = useState("");
  const draftIdentity = JSON.stringify([mask, side, quantity, slippage, disabled]);
  const liveDraft = useRef(draftIdentity);
  useLayoutEffect(() => { liveDraft.current = draftIdentity; }, [draftIdentity]);
  const valid = quantity.trim() !== "" && slippage.trim() !== "";
  const quote = useTradeQuote(group, mask, side, protocol, quantity, slippage, valid);
  const preview = quote?.preview;
  const cashLabel = side === "buy" ? "Total cost" : "Proceeds";
  const limitLabel = side === "buy" ? "Max cost" : "Min receipt";
  const cash = (value: bigint) => format(value) + " tUSDC";
  const collateralLow = wallet && group.inventory && preview && side === "buy" &&
    buyCollateralStatus(group.inventory.collateral, preview.quote) === "insufficient";
  const positionLow = wallet && group.inventory && preview && side === "sell" &&
    maskIndices(mask, group.strikes.length + 1).some((index) => (group.inventory!.atoms[index] ?? 0n) < preview.quantity);
  async function prepare(focus: HTMLElement) {
    if (!wallet || preparing) return;
    const generation = session.sessionGeneration();
    setPreparing(true);
    setReviewError("");
    try {
      const fresh = await protocol.getGroup(group.address, wallet);
      if (!focus.isConnected || generation !== session.sessionGeneration() || liveDraft.current !== draftIdentity) return;
      const result = previewTrade(protocol, fresh, side, mask, quantity, slippage);
      if (fresh.status !== "Open") { setReviewError("Market not open."); return; }
      if (!fresh.inventory) { setReviewError("Balances unavailable."); return; }
      if (side === "buy" && buyCollateralStatus(fresh.inventory.collateral, result.quote) === "insufficient") {
        setReviewError("Insufficient tUSDC."); return;
      }
      if (side === "sell" && maskIndices(mask, fresh.strikes.length + 1).some((index) => (fresh.inventory!.atoms[index] ?? 0n) < result.quantity)) {
        setReviewError("Insufficient shares."); return;
      }
      request({ kind: side, mask, amount: result.quantity, slippage: result.tolerance },
        { group: fresh, focus, facts: [
          ["Market", marketTitle(fresh, undefined, "compact")],
          ["Ranges", selectedIntervalDescription(fresh.strikes, mask, fresh.label)], ["Quantity", format(result.quantity)],
          ["Marginal price", percent(protocol.maskPrice(fresh, mask))], [cashLabel, cash(result.quote.cash)],
          ["Fee", cash(result.quote.fee)], [limitLabel, cash(result.quote.limit)],
          ["Avg. price", percent(result.quote.average)], ["Rounding", side === "buy" ? "Cost up" : "Proceeds down"],
        ] });
    } catch (error) {
      setReviewError(protocol.error(error));
    } finally {
      setPreparing(false);
    }
  }
  return <Card id="trade" className="trade-ticket"><Flex direction="column" gap="4" p={{ initial: "1", sm: "2" }}>
    <RadioGroup.Root aria-label="Trade side" orientation="horizontal" value={side}
      onValueChange={(value) => direction(value === "sell" ? "sell" : "buy")}
      onFocus={(event) => {
        const { target, relatedTarget, currentTarget } = event;
        if (target instanceof HTMLButtonElement && relatedTarget instanceof HTMLButtonElement &&
            currentTarget.contains(relatedTarget) && target.getAttribute("role") === "radio") {
          direction(target.value === "sell" ? "sell" : "buy");
        }
      }}>
      <Flex gap="4"><RadioGroup.Item value="buy">Buy</RadioGroup.Item><RadioGroup.Item value="sell">Sell</RadioGroup.Item></Flex>
    </RadioGroup.Root>
        <Grid columns="minmax(0, 1fr) minmax(0, 1fr)" gap="3">
          <Text as="label" size="2">Quantity<TextField.Root mt="1" inputMode="decimal" value={quantity} onChange={(event) => setQuantity(event.currentTarget.value)} /></Text>
          <Text as="label" size="2">Max slippage<TextField.Root mt="1" inputMode="decimal" value={slippage} onChange={(event) => setSlippage(event.currentTarget.value)} /></Text>
        </Grid>
        <div aria-live="polite" aria-atomic="true">
          <Facts emphasize={cashLabel} rows={[
            ["Marginal price", percent(protocol.maskPrice(group, mask))],
            ...(preview ? [
              [cashLabel, cash(preview.quote.cash)],
              [limitLabel, cash(preview.quote.limit)],
            ] satisfies [string, React.ReactNode][] : []),
          ]} />
          {quote?.error && <Text color="red" size="2">{quote.error}</Text>}
        </div>
        {(collateralLow || positionLow) && <Text size="2" color="red">{collateralLow ? "Insufficient tUSDC." : "Insufficient shares."}</Text>}
        {reviewError && <Problem>{reviewError}</Problem>}
        {wallet ? <Button size="3" loading={preparing} disabled={disabled || !preview || Boolean(collateralLow || positionLow)}
          onClick={(event) => void prepare(event.currentTarget)}>Review {side === "buy" ? "buy" : "sell"}</Button> : <Button size="3" onClick={connect}>Connect wallet</Button>}
  </Flex></Card>;
}

function Section({ children }: { children: React.ReactNode }) {
  return <Card mt="4" className="narrow"><Flex direction="column" gap="4" p="2">{children}</Flex></Card>;
}

function Quantity({ kind, label, disabled, request, mask }: {
  kind: "lpDeposit" | "split" | "merge" | "wrap" | "unwrap" | "redeem"; label: string;
  disabled: boolean; request: RequestAction; mask?: number;
}) {
  return <Form label={label} disabled={disabled} submit={(data) => request({
    kind, amount: amount(String(data.get("quantity"))),
  }, { mask })}><Field name="quantity" label={label + " quantity"} initial="1" /></Form>;
}

function WrapperPanel({ group, protocol, mask, disabled, open, names, request }: Omit<Props, "connect"> & { mask: number; open: boolean; names: string[] }) {
  const { wallet, revision } = useWorkspace();
  const snapshot = useWrapperQuery(group, mask, protocol, wallet, revision);
  const wrapper = snapshot?.data;
  const atoms = maskIndices(mask, names.length);
  const ready = Boolean(wrapper?.active);
  const canActivate = Boolean(wrapper && atoms.every((index) => wrapper.initialized & (1 << index)));
  disabled ||= snapshot?.stale || !snapshot;
  return <>
    {wrapper === undefined ? <Text size="2" role="status">Loading wrapper…</Text> : !wrapper ? open &&
      <Flex><Button disabled={disabled} onClick={() => request({ kind: "initializeWrapper" }, { mask })}>Initialize wrapper</Button></Flex>
      : <>
        {!ready && open && <Flex gap="2" wrap="wrap">{atoms.filter((index) => !(wrapper.initialized & (1 << index))).map((index) =>
          <Button key={index} variant="soft" disabled={disabled} onClick={() => request({ kind: "initializeWrapperEscrow", index }, { mask })}>
            Initialize escrow: {names[index]}</Button>)}
          {canActivate && <Button disabled={disabled} onClick={() => request({ kind: "activateWrapper" }, { mask })}>Activate wrapper</Button>}
        </Flex>}
        {ready && <>
          <Facts rows={[["Wrapped balance", wrapper.balance === null ? "—" : format(wrapper.balance)]]} />
          {open && <Quantity kind="wrap" label="Wrap" disabled={disabled} request={request} mask={mask} />}
          <Quantity kind="unwrap" label="Unwrap" disabled={disabled} request={request} mask={mask} />
        </>}
      </>}
  </>;
}

function Liquidity({ group, protocol, disabled, phase, request, names }: Omit<Props, "connect"> & { phase: Status; names: string[] }) {
  const { wallet, clock } = useWorkspace();
  const creator = wallet?.equals(group.creator);
  const funding = clock !== null && clock < group.expiry;
  const canFundOpening = group.vault >= group.reserve && group.lpSupply > 0n;
  const [shares, setShares] = useState("1");
  const exit = phase === "Resolved" || phase === "Canceled";
  let estimate: bigint | null = null;
  if (exit && group.lpSupply > 0n) {
    try { estimate = protocol.lpEstimate(group, amount(shares)); }
    catch { /* Invalid quantities cannot be submitted. */ }
  }
  return <Section>
    <Facts rows={[
      ["Your shares", group.inventory ? format(group.inventory.shares) : "—"],
      ...(phase === "Funding" && creator && funding ? [["Required reserve", format(group.reserve) + " tUSDC"] satisfies [string, string]] : []),
    ]} />
    {(phase === "Open" || phase === "Frozen") && <Text size="2">Liquidity locked</Text>}
    {phase === "Funding" && <>
      {creator && funding && names.some((_, index) => !(group.initialized & (1 << index))) && <Flex gap="2" wrap="wrap">
        {names.map((name, index) => !(group.initialized & (1 << index)) && <Button key={name} variant="soft" disabled={disabled}
          onClick={() => request({ kind: "initializeAtom", index })}>Initialize {name}</Button>)}
      </Flex>}
      {funding && <>
        <Quantity kind="lpDeposit" label="Deposit tUSDC" disabled={disabled} request={request} />
        <Form label="Withdraw funding" disabled={disabled} submit={(data) => {
          const shares = amount(String(data.get("shares")), "Shares");
          request({ kind: "lpWithdrawFunding", shares, minimum: shares });
        }}>
          <Field name="shares" label="Shares" initial="1" />
        </Form>
      </>}
      <Flex gap="2" wrap="wrap">
        {creator && funding && <Button disabled={disabled || group.initialized !== allMask(names.length) || !canFundOpening} onClick={() => request({ kind: "openGroup" })}>Open market</Button>}
        {(creator || !funding) && <Button variant="soft" color="red" disabled={disabled} onClick={() => request({ kind: "cancelGroup" })}>Cancel market</Button>}
      </Flex>
    </>}
    {exit && group.lpSupply > 0n && <Form label="Withdraw residual" disabled={disabled || estimate === null || !group.inventory?.shares || (estimate !== null && amount(shares) > group.inventory.shares)} submit={(data) => {
        const quantity = amount(String(data.get("shares")));
        const minimum = amount(String(data.get("minimum")), "Minimum tUSDC");
        if (protocol.lpEstimate(group, quantity) < minimum) throw new Error("Residual below minimum.");
        request({ kind: "lpExit", shares: quantity, minimum });
      }}>
        <Field name="shares" label="Shares" initial="1" onChange={setShares} />
        <Facts rows={[["Estimated residual", estimate === null ? "—" : format(estimate) + " tUSDC"]]} />
        <Field name="minimum" label="Minimum tUSDC" initial="0.000001" />
      </Form>}
  </Section>;
}

function Settlement({ group, protocol, disabled, phase, request, names }: Omit<Props, "connect"> & { phase: Status; names: string[] }) {
  const [proof, setProof] = useState<{ fixture: unknown; price: bigint }>();
  const [error, setError] = useState("");
  async function load(read: () => unknown | Promise<unknown>) {
    setProof(undefined);
    setError("");
    try {
      const fixture = await read();
      const { price } = protocol.inspectProof(group, fixture);
      setProof({ fixture, price });
    } catch (failure) { setError(protocol.error(failure)); }
  }
  return <Section>
    {phase === "Frozen" ? <>
      {group.status === "Open" && <Flex><Button disabled={disabled} onClick={() => request({ kind: "freeze" })}>Freeze market</Button></Flex>}
      <Text as="label" size="2">Scenario proof JSON<br /><input className="file" type="file" accept=".json,application/json"
        onChange={(event) => { const file = event.currentTarget.files?.[0]; if (file) void load(() => readScenarioFixture(file)); }} /></Text>
      <Flex><Button variant="soft" onClick={() => void load(() => loadScenarioBackup(group))}>Use browser backup</Button></Flex>
      {error && <Problem>{error}</Problem>}
      {proof && <Facts rows={[["Committed price", strikePrice(proof.price, group.label)]]} />}
      <Flex><Button disabled={disabled || !proof} onClick={() => proof && request({ kind: "resolve", fixture: proof.fixture },
        { facts: [["Committed price", strikePrice(proof.price, group.label)]] })}>Resolve market</Button></Flex>
    </> : <>
      <Facts rows={[["Winning range", group.winner === null ? "—" : names[group.winner]], ["Terminal price", group.price === null ? "—" : strikePrice(group.price, group.label)]]} />
      <Quantity kind="redeem" label="Redeem winnings" disabled={disabled} request={request} />
    </>}
  </Section>;
}

function Details({ group, phase }: { group: Group; phase: Status }) {
  const { network } = useWorkspace();
  const data = network.connection && inspectMarket(group.source, network.connection.programId);
  return <Section>
    <Facts rows={[
      ["Vault balance", format(group.vault) + " tUSDC"], ...marketRiskRows(group, phase),
      ["Liquidity shares", format(group.lpSupply)],
      ["Trading fee", format(group.feeBps, 2) + "%"], ["Scenario root", group.root],
      ["Scenario leaf", group.leafIndex], ["Proof depth", group.depth],
    ]} />
    {data && <>
      <Separator size="4" />
      <Heading as="h3" size="3">Program accounts</Heading>
      <Facts rows={[
        ["Market", data.group.toBase58()], ["Program", data.programId.toBase58()], ["Creator", data.creator.toBase58()],
        ["Config", data.config.toBase58()], ["Vault address", data.vault.toBase58()], ["Liquidity mint", data.lpMint.toBase58()],
        ...data.atoms.map(({ index, mint, initialized }): [string, string] => [`Range ${index + 1} mint`, initialized ? mint.toBase58() : "Not initialized"]),
      ]} />
    </>}
  </Section>;
}
