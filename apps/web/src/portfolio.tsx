import { Badge, Card, Flex, Heading, Link, Separator, Text } from "@radix-ui/themes";
import { useRead } from "./lib/hooks/use-read";
import { marketExpiry, marketTitle } from "./lib/market-title";
import { selectedIntervalDescription } from "./lib/outcome-selection";
import { readPortfolio } from "./lib/portfolio";
import { marketPath } from "./lib/routes";
import { useWorkspace } from "./lib/workspace";
import { format, intervals } from "./units";
import { Facts } from "./ui";

import type { Listing } from "./lib/discovery-account";

type Position = Awaited<ReturnType<typeof readPortfolio>>["positions"][number];
const expiryTime = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", timeStyle: "short" });

export function Portfolio({ listings }: { listings?: Listing[] }) {
  const { network, wallet, walletKey, revision, collateral } = useWorkspace();
  const connection = network.connection;
  const portfolio = useRead(wallet && connection && network.verified ? connection : null, "portfolio:" + walletKey, revision,
    () => readPortfolio(connection!.readConnection, connection!.programId, wallet!));
  const grouped = new Map<string, Position[]>();
  for (const position of portfolio?.data?.positions ?? []) {
    const id = position.group.toBase58();
    const positions = grouped.get(id);
    if (positions) positions.push(position);
    else grouped.set(id, [position]);
  }
  const markets = Array.from(grouped, ([address, positions]) => {
    const group = listings?.find((entry) => entry.address === address);
    return { address, positions, group, title: group ? marketTitle(group) : address };
  });
  const titled = markets.map((entry) => {
    if (!entry.group || markets.filter(({ title }) => title === entry.title).length === 1) return entry;
    const date = marketExpiry(entry.group.expiry);
    return date ? { ...entry, title: entry.title + " · " + expiryTime.format(date) + " UTC" } : entry;
  });
  return <Flex direction="column" gap="4" className="narrow">
    <Heading as="h1" size="7">Portfolio</Heading>
    {wallet && <>
      <Card><Facts rows={[["tUSDC", collateral === null ? "—" : format(collateral)]]} /></Card>
      {portfolio?.stale && <Text size="2" color="gray" role="status">Reconnecting…</Text>}
      {!portfolio?.data ? <Text role="status">Loading…</Text> :
        titled.map(({ address, title, group, positions }) => <Card key={address} asChild>
          <section aria-labelledby={`position-${address}`}>
            <Flex direction="column" gap="2">
              <Heading id={`position-${address}`} size="3" as="h2" className="break-text">
                <Link href={"#" + marketPath(positions[0].group)}>
                  {titled.some((other) => other.address !== address && other.title === title) ? title + " · " + address : title}
                </Link>
              </Heading>
              {positions.map((position, index) => {
                const label = position.kind === "lp" ? "Liquidity shares" : position.kind === "wrapper"
                  ? group ? selectedIntervalDescription(group.strikes, position.mask, group.label) : "Wrapped position"
                  : group ? intervals(group.strikes, group.label)[position.index] : "Position";
                return <Flex key={position.mint} direction="column" gap="2">
                  {index > 0 && <Separator size="4" />}
                  <Flex gap="2" justify="between" align="baseline">
                    <Text size="2">{label}</Text><Text size="2" weight="medium">{format(position.amount)}</Text>
                  </Flex>
                  {position.kind === "atom" && position.redeemableAmount > 0n &&
                    <Flex><Badge color="green">Redeemable: {format(position.redeemableAmount)}</Badge></Flex>}
                  {position.kind === "wrapper" && position.unwrapBeforeRedeem && <Text size="2">Unwrap to redeem</Text>}
                </Flex>;
              })}
            </Flex>
          </section>
        </Card>)}
    </>}
  </Flex>;
}
