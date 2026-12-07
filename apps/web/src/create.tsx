import { Button, Card, Checkbox, Flex, Grid, Heading, Tabs, Text } from "@radix-ui/themes";
import type { PublicKey } from "@solana/web3.js";
import { useState } from "react";
import { availableGroupAddress, generateScenario, importScenario, reviewCreateMarket, validateCreateStep, type MarketDraft, type ScenarioDraft } from "./lib/create-market";
import { DisplayError } from "./lib/errors";
import { marketTitle } from "./lib/market-title";
import { saveScenarioBackup } from "./lib/scenario-backup";
import { useWorkspace } from "./lib/workspace";
import type { RequestAction } from "./workspace-app";
import { readScenarioFixture } from "./scenario-file";
import { amount, integer, strikePrice } from "./units";
import { Field, Form, Problem } from "./ui";

export function CreateMarket({ request, disabled }: { request: RequestAction; disabled: boolean }) {
  const { wallet, walletKey, protocol, clock, configured, session } = useWorkspace();
  const [draft, setDraft] = useState<MarketDraft>();
  const [fields, setFields] = useState({ asset: "", id: "1", expiry: "", strikes: "", liquidity: "4", fee: "20" });
  const [checking, setChecking] = useState(false);
  const [availabilityError, setAvailabilityError] = useState("");
  return <Flex direction="column" gap="4">
    <Heading as="h1" size="7">Create market</Heading>
    {wallet && <Card className="narrow">
      <Flex direction="column" gap="4" p="2">
        {configured === false && <Problem>Creation unavailable.</Problem>}
        {!draft && (
          <Form label="Continue to scenario" disabled={disabled || !configured || !protocol || checking} submit={(data) => {
            if (!protocol || clock === null || checking) return;
            setAvailabilityError("");
            const value = (key: keyof typeof fields) => String(data.get(key));
            const expiration = new Date(value("expiry") + "Z").getTime();
            if (!Number.isFinite(expiration) || expiration < 0) throw new DisplayError("Invalid UTC expiry.");
            const params = {
              id: integer(value("id"), "Group ID"), expiry: BigInt(Math.floor(expiration / 1000)),
              label: value("asset").trim(), strikes: value("strikes").split(",").map((strike) => amount(strike, "Strike")),
              b: amount(value("liquidity"), "Liquidity"), feeBps: integer(value("fee"), "Fee", 100n),
            };
            validateCreateStep("ranges", params, clock);
            setFields({ asset: value("asset"), id: value("id"), expiry: value("expiry"),
              strikes: value("strikes"), liquidity: value("liquidity"), fee: value("fee") });
            setChecking(true);
            const generation = session.sessionGeneration();
            void availableGroupAddress(protocol, wallet, params.id).then(() => {
              if (generation === session.sessionGeneration()) setDraft(params);
            }, (error) => {
              if (generation === session.sessionGeneration()) {
                setAvailabilityError(error instanceof DisplayError ? error.message : "Unable to check the group ID.");
              }
            }).finally(() => setChecking(false));
          }}>
            <Grid columns={{ initial: "1", xs: "2" }} gap="3">
              <Field name="asset" label="Asset" initial={fields.asset} mode="text" />
              <Field name="id" label="Group ID" initial={fields.id} mode="numeric" />
              <Text as="label" size="2" weight="medium">Expiry (UTC)<br /><input className="file" required name="expiry" type="datetime-local" defaultValue={fields.expiry} /></Text>
              <Field name="strikes" label="Strikes (comma-separated)" initial={fields.strikes} mode="text" />
              <Field name="liquidity" label="Liquidity parameter" initial={fields.liquidity} />
              <Field name="fee" label="Fee (bps)" initial={fields.fee} mode="numeric" />
            </Grid>
            {availabilityError && <Problem>{availabilityError}</Problem>}
          </Form>
        )}
        {draft && protocol && clock !== null && <Scenario key={walletKey} draft={draft} disabled={disabled || !configured} edit={() => setDraft(undefined)}
          prepare={async (get) => {
            const address = await protocol.groupAddress(wallet, draft.id);
            const { scenario } = importScenario(address, draft.expiry, await get(address));
            return scenario;
          }}
          review={async (scenario, focus) => {
            await reviewCreateMarket(protocol, wallet, draft, clock, scenario);
            request({ kind: "initializeGroup", params: draft, scenario }, { focus, facts: [
              ["Market", marketTitle(draft, undefined, "compact")], ["Strikes", draft.strikes.map((price) => strikePrice(price, draft.label)).join(", ")],
              ["Committed price", strikePrice(BigInt(scenario.price), draft.label)],
            ] });
          }} />}
      </Flex>
    </Card>}
  </Flex>;
}

function Scenario({ draft, prepare, review, edit, disabled }: {
  draft: MarketDraft; disabled: boolean; edit: () => void; review: (scenario: ScenarioDraft, focus: HTMLElement) => Promise<void>;
  prepare: (get: (address: PublicKey) => unknown | Promise<unknown>) => Promise<ScenarioDraft>;
}) {
  const [scenario, setScenario] = useState<ScenarioDraft>();
  const [error, setError] = useState("");
  const [warning, setWarning] = useState("");
  const [exported, setExported] = useState(false);
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);
  async function work(operation: () => Promise<void>) {
    setBusy(true);
    setError("");
    try { await operation(); }
    catch (failure) { setError(failure instanceof DisplayError ? failure.message : "Could not validate the scenario."); }
    finally { setBusy(false); }
  }
  const load = (get: Parameters<typeof prepare>[0]) => void work(async () => {
    setScenario(undefined);
    setExported(false);
    setSaved(false);
    setWarning("");
    setScenario(await prepare(get));
  });
  function download() {
    if (!scenario) return;
    const link = document.createElement("a");
    const url = URL.createObjectURL(new Blob([JSON.stringify(scenario)], { type: "application/json" }));
    link.href = url;
    link.download = `sors-scenario-${scenario.group}.json`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 0);
    setExported(true);
    try { saveScenarioBackup(scenario); }
    catch (failure) { if (failure instanceof Error) setWarning(failure.message); }
  }
  return <Flex direction="column" gap="4">
    <Heading as="h2" size="4">Settlement scenario</Heading>
    <Tabs.Root defaultValue="generate">
      <Tabs.List aria-label="Scenario source"><Tabs.Trigger value="generate">Generate</Tabs.Trigger><Tabs.Trigger value="import">Import</Tabs.Trigger></Tabs.List>
      <Tabs.Content value="generate">
        <Flex direction="column" pt="3"><Form label="Generate scenario" disabled={disabled || busy} submit={(data) => load((address) => generateScenario(address, draft.expiry,
          String(data.get("prices")).split(",").map((price) => amount(price, "Scenario price")),
          Number(integer(String(data.get("leaf")), "Leaf index", 65_535n))))}>
          <Field name="prices" label="Scenario prices (comma-separated)" mode="text" />
          <Field name="leaf" label="Leaf index" initial="0" mode="numeric" />
        </Form></Flex>
      </Tabs.Content>
      <Tabs.Content value="import">
        <Flex direction="column" pt="3"><Text as="label" size="2">Scenario JSON<br /><input className="file" type="file" disabled={disabled || busy} accept=".json,application/json"
          onChange={(event) => { const file = event.currentTarget.files?.[0]; if (file) load(() => readScenarioFixture(file)); }} /></Text></Flex>
      </Tabs.Content>
    </Tabs.Root>
    {error && <Problem>{error}</Problem>}
    {warning && <Text size="2" role="status">{warning}</Text>}
    {scenario && <Flex direction="column" gap="3">
      <Flex><Button variant="soft" onClick={download}>Download scenario JSON</Button></Flex>
      <Text as="label" size="2"><Flex gap="2" align="center"><Checkbox disabled={!exported} checked={saved} onCheckedChange={(checked) => setSaved(checked === true)} />Scenario saved</Flex></Text>
    </Flex>}
    <Flex gap="2" wrap="wrap">
      <Button color="gray" variant="soft" disabled={busy} onClick={edit}>Back</Button>
      {scenario && <Button disabled={disabled || busy || !saved} onClick={(event) => {
        const focus = event.currentTarget;
        void work(() => review(scenario, focus));
      }}>Review market</Button>}
    </Flex>
  </Flex>;
}
