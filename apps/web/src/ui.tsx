import { Badge, Button, Callout, Dialog, Flex, Grid, Heading, Text, TextField } from "@radix-ui/themes";
import { useState, type FormEvent, type ReactNode } from "react";
import { useWorkspace } from "./lib/workspace";

export const settlementDisclosure = "This market settles to a committed scenario price, not an observed market price or an external oracle.";

export function NetworkBadge() {
  const { cluster } = useWorkspace();
  return <Badge color="gray" variant="soft">{cluster.name === "devnet" ? "Solana Devnet" : "Localnet"}</Badge>;
}

export function Problem({ children }: { children: ReactNode }) {
  return <Callout.Root color="red" role="alert"><Callout.Text>{children}</Callout.Text></Callout.Root>;
}

export function ReceiptStatus() {
  const { receipt, dismissReceipt, journalWarnings } = useWorkspace();
  if (!receipt) return null;
  const state = receipt;
  const pendingBlock = state.phase.startsWith("Pending: ");
  const explorer = (signature: string) => `https://explorer.solana.com/tx/${signature}?cluster=devnet`;
  return <Callout.Root color={state.error ? "red" : "gray"}>
    <Flex direction="column" gap="2">
      <div aria-live="polite">
        {pendingBlock ? <Heading as="h2" size="2">{state.phase}</Heading> : <Text weight="bold">{state.phase}</Text>}
        {state.step && <Text> · {state.step}</Text>}
        {state.error && <Text as="p">{state.error.replace("Claim is not the winning outcome", "Not a winning position")}</Text>}
        {journalWarnings.includes("storage-unavailable") && <Text as="p">Recovery unavailable. Keep this page open.</Text>}
        {state.acknowledge && <Text as="p">Check balances before retrying.</Text>}
      </div>
      {state.signature && <Signature label="Transaction signature" value={state.signature} href={explorer(state.signature)} />}
      {state.setupSignature && <Signature label="Setup signature" value={state.setupSignature} href={explorer(state.setupSignature)} />}
      <Flex gap="2" wrap="wrap">
        {state.checkStatus && <Button type="button" variant={pendingBlock ? "solid" : "soft"}
          highContrast={pendingBlock} onClick={state.checkStatus}>Check status</Button>}
        {state.acknowledge && <Button type="button" variant="soft" onClick={state.acknowledge}>
          {state.phase === "Invalid recovery record" ? "Acknowledge" : "Acknowledge expiry"}
        </Button>}
        {dismissReceipt && <Button type="button" variant="ghost" onClick={dismissReceipt}>Dismiss</Button>}
      </Flex>
    </Flex>
  </Callout.Root>;
}

function Signature({ label, value, href }: { label: string; value: string; href: string }) {
  const { cluster } = useWorkspace();
  return <Text size="2" className="break-text">{label}: {cluster.name === "devnet"
    ? <a href={href} target="_blank" rel="noreferrer">{value}</a> : value}</Text>;
}

export function Review({ open, onOpenChange, title, children, approve, disabled, returnFocus }: {
  open: boolean; onOpenChange: (open: boolean) => void; title: string; children: ReactNode;
  approve: () => void; disabled: boolean; returnFocus: HTMLElement | null;
}) {
  return <Dialog.Root open={open} onOpenChange={onOpenChange}>
    <Dialog.Content maxWidth="480px" onCloseAutoFocus={(event) => {
      if (!returnFocus?.isConnected) return;
      event.preventDefault();
      if (returnFocus.matches(":disabled")) document.querySelector<HTMLElement>("main")?.focus();
      else returnFocus.focus();
    }}>
      <Flex direction="column" gap="4">
        <div><Dialog.Title mb="2">{title}</Dialog.Title><NetworkBadge /></div>
        {children}
        <Dialog.Description mb="0" size="2" color="gray">{settlementDisclosure}</Dialog.Description>
        <Flex justify="end" gap="2" wrap="wrap">
          <Dialog.Close><Button type="button" color="gray" variant="soft">Back</Button></Dialog.Close>
          <Button type="button" highContrast disabled={disabled} onClick={approve}>Confirm</Button>
        </Flex>
      </Flex>
    </Dialog.Content>
  </Dialog.Root>;
}

export function Facts({ rows, emphasize }: { rows: [string, ReactNode][]; emphasize?: string }) {
  return <Grid asChild columns="minmax(0, 1fr) minmax(0, 2fr)" gapX="4" gapY="2">
    <dl className="facts">{rows.map(([name, value]) => <div key={name}>
      <Text asChild color={name === emphasize ? undefined : "gray"} size={name === emphasize ? "3" : "2"}
        weight={name === emphasize ? "bold" : undefined}><dt>{name}</dt></Text>
      <Text asChild size={name === emphasize ? "3" : "2"} weight={name === emphasize ? "bold" : "medium"}><dd className="break-text">{value}</dd></Text>
    </div>)}</dl>
  </Grid>;
}

export function Field({ name, label, initial, mode = "decimal", onChange }: {
  name: string; label: string; initial?: string; mode?: "decimal" | "numeric" | "text"; onChange?: (value: string) => void;
}) {
  return <Text as="label" size="2" weight="medium">
    {label}<TextField.Root mt="1" required name={name} inputMode={mode} defaultValue={initial}
      onChange={(event) => onChange?.(event.currentTarget.value)} />
  </Text>;
}

export function Form({ submit, label, disabled, children }: {
  submit: (data: FormData) => unknown; label: string; disabled: boolean; children: ReactNode;
}) {
  const [error, setError] = useState("");
  function handle(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    try { submit(new FormData(event.currentTarget)); setError(""); }
    catch (failure) { setError(failure instanceof Error ? failure.message : "Invalid input."); }
  }
  return <form onSubmit={handle}><Flex direction="column" gap="3">
    {children}{error && <Problem>{error}</Problem>}
    <Flex><Button disabled={disabled} type="submit">{label}</Button></Flex>
  </Flex></form>;
}
