// What a cluster costs, and whether a plan of OpenTofu's is one that may be carried out. Nothing here reaches a cloud.
import prices from "./prices.json" with { type: "json" };

export type Cloud = "aws" | "gcp";
export interface Wish { cloud: Cloud; workers: number; hours: number; metal: boolean; spot: boolean }

/** Each server's disk, in GB: the system, the pool's file, and the 20 GiB that a worker keeps free. */
export const disk = 60;
export const { read } = prices;
/** Everything made carries two labels: the id, and a mark that no other `up` has, as an id can be drawn twice. */
export const label = "forkex-cloud", markLabel = `${label}-mark`;
const hoursInMonth = 730;

interface Kind { vcpus: number; memory: number; hour: number; spot?: number }
const kinds = (cloud: Cloud): Record<string, Kind> => prices[cloud].servers;

/** The servers a wish asks for. With one worker there is no control server, as the worker is that too. */
export function servers({ cloud, workers, metal }: Wish): { type: string; count: number; role: string }[] {
  const worker = cloud === "gcp" ? "n2-standard-4" : metal ? "m5zn.metal" : "c8i.2xlarge";
  if (workers === 1) return [{ type: worker, count: 1, role: "Virtax's control node, worker and ingress node, and Forkex" }];
  return [{ type: worker, count: workers, role: "Virtax workers, with Forkex on each" }, { type: cloud === "gcp" ? "e2-standard-2" : "t3.medium", count: 1, role: "Virtax's control node and ingress node" }];
}
export const size = (cloud: Cloud, type: string): Kind => {
  const kind = kinds(cloud)[type];
  if (!kind) throw new Error(`there is no price for ${type}, so it can't be made`);
  return kind;
};

/** One server's price for an hour, with its disk and its public address. */
export function hourly(cloud: Cloud, type: string, spot: boolean, gigabytes: number): number {
  const kind = size(cloud, type), { diskGBMonth } = prices[cloud];
  const server = spot ? kind.spot : kind.hour;
  if (server === undefined) throw new Error(`there is no spot price for ${type}, so it can't be made`);
  return server + (diskGBMonth * gigabytes) / hoursInMonth + (spot ? prices.gcp.addressSpot : prices[cloud].address);
}
export const perHour = (wish: Wish): number => servers(wish).reduce((sum, { type, count }) => sum + count * hourly(wish.cloud, type, wish.spot, disk), 0);
export const priceOf = (cloud: Cloud): { region: string; source: string; bucketGBMonth: number } => prices[cloud];

type Row = Record<string, any>;
export interface Change { type: string; address: string; change: { actions: string[]; before?: Row | null; after?: Row | null } }
export interface Plan { resource_changes?: Change[]; output_changes?: Record<string, { after_sensitive?: unknown }> }

/** What has no label of its own is part of something that has: where it names that, the kind of that, and where that one has the same. */
const wholes: Record<string, [names: string, type: string, by: string][]> = {
  aws_route_table_association: [["subnet_id", "aws_subnet", "id"], ["route_table_id", "aws_route_table", "id"]], aws_iam_role_policy: [["role", "aws_iam_role", "name"]],
  aws_s3_bucket_public_access_block: [["bucket", "aws_s3_bucket", "bucket"]], google_storage_bucket_iam_member: [["bucket", "google_storage_bucket", "name"]],
};
/** Where each kind of thing shows its id. One without labels has its mark as its description. */
const shows: Record<string, "tags_all" | "effective_labels" | "name" | "account_id"> = {
  aws_vpc: "tags_all", aws_internet_gateway: "tags_all", aws_subnet: "tags_all", aws_route_table: "tags_all", aws_security_group: "tags_all", aws_key_pair: "tags_all",
  aws_instance: "tags_all", aws_s3_bucket: "tags_all", aws_iam_role: "tags_all", aws_iam_instance_profile: "tags_all",
  google_compute_instance: "effective_labels", google_storage_bucket: "effective_labels",
  google_compute_network: "name", google_compute_subnetwork: "name", google_compute_firewall: "name", google_service_account: "account_id",
};
function unlabelled({ type }: Change, row: Row, id: string, mark: string | undefined): string | undefined {
  if (wholes[type]) return undefined;
  const at = shows[type];
  if (!at) return "is of a kind that this command doesn't make";
  const name = `${label}-${id}`, value: unknown = row[at], labels = at === "tags_all" || at === "effective_labels" ? (value ?? {}) as Row : undefined;
  if (labels ? labels[label] !== id : value !== name && !String(value).startsWith(`${name}-`)) return labels ? `doesn't carry the label ${label}=${id}` : `isn't named ${name}`;
  return mark && (labels ? labels[markLabel] === mark : row["description"] === `${markLabel}=${mark}`) ? undefined : `doesn't carry the mark of the \`up\` that made ${id}`;
}

const same = (one: unknown, other: unknown): boolean => JSON.stringify(one) === JSON.stringify(other);
const doors = ["22", "7400"];

/** What is let in from outside that should not be. */
function open({ type }: Change, row: Row, caller: string): string[] {
  if (type === "aws_security_group") return ((row["ingress"] ?? [undefined]) as (Row | undefined)[]).flatMap((rule) => {
    if (!rule) return ["doesn't say what it lets in"];
    const inside = rule["self"] === true && !rule["cidr_blocks"]?.length;
    const known = rule["protocol"] === "tcp" && rule["from_port"] === rule["to_port"] && doors.includes(String(rule["from_port"])) && same(rule["cidr_blocks"], [caller]);
    const more = [...(rule["ipv6_cidr_blocks"] ?? []), ...(rule["prefix_list_ids"] ?? []), ...(rule["security_groups"] ?? [])];
    return (inside || known) && more.length === 0 ? [] : [`lets in ports ${rule["from_port"]} to ${rule["to_port"]} from ${[...(rule["cidr_blocks"] ?? []), ...more].join(", ") || "somewhere unknown"}`];
  });
  if (type === "google_compute_firewall") {
    if (row["direction"] !== "INGRESS") return [];
    const inside = same(row["source_ranges"], ["10.10.0.0/24"]);
    const known = same(row["source_ranges"], [caller]) && (row["allow"] as Row[]).every(({ protocol, ports }) => protocol === "tcp" && ports?.length > 0 && ports.every((port: string) => doors.includes(port)));
    return inside || known ? [] : [`lets in ${JSON.stringify(row["allow"])} from ${row["source_ranges"]?.join(", ") ?? "somewhere unknown"}`];
  }
  return [];
}

/** Why a server might outlive its hours, or leave its disk behind. */
function endless({ type }: Change, row: Row, hours: number): string[] {
  const problems: string[] = [];
  if (type === "aws_instance") {
    if (row["instance_initiated_shutdown_behavior"] !== "terminate") problems.push("isn't removed when it powers off");
    if (!String(row["user_data"]).includes(`$(date +%s) + ${hours * 3600}))`) || !String(row["user_data"]).includes("enable --now forkex-end.timer")) problems.push(`doesn't end by itself after ${hours} hours`);
    if (row["root_block_device"]?.[0]?.["delete_on_termination"] !== true) problems.push("leaves its disk behind");
  }
  if (type === "google_compute_instance") {
    const plan = row["scheduling"]?.[0];
    if (plan?.["instance_termination_action"] !== "DELETE" || plan?.["max_run_duration"]?.[0]?.["seconds"] !== hours * 3600) problems.push(`doesn't end by itself after ${hours} hours`);
    if (row["boot_disk"]?.[0]?.["auto_delete"] !== true) problems.push("leaves its disk behind");
  }
  return problems;
}

const secret = /PRIVATE KEY|\b(?:AKIA|ASIA)[0-9A-Z]{16}\b|\bya29\.|"private_key"/;

/** Everything about a plan that forbids carrying it out. */
export function problems(plan: Plan, wish: Wish, id: string, caller: string, mark: string | undefined): string[] {
  const found: string[] = [];
  let sum = 0;
  if (!/^\d{1,3}(\.\d{1,3}){3}\/32$/.test(caller)) found.push(`${caller} isn't a single address`);
  for (const each of plan.resource_changes ?? []) {
    const { actions, after } = each.change, say = (what: string): void => void found.push(`${each.address} ${what}`);
    if (same(actions, ["read"])) continue;
    if (!same(actions, ["create"]) || !after) { say(`would be changed (${actions.join(", ")}), and only new things are made`); continue; }
    const nameless = unlabelled(each, after, id, mark);
    if (nameless) say(nameless);
    for (const what of [...open(each, after, caller), ...endless(each, after, wish.hours)]) say(what);
    if (each.type !== "aws_instance" && each.type !== "google_compute_instance") continue;
    const aws = each.type === "aws_instance", type = aws ? after["instance_type"] : after["machine_type"];
    const gigabytes = aws ? after["root_block_device"]?.[0]?.["volume_size"] : after["boot_disk"]?.[0]?.["initialize_params"]?.[0]?.["size"];
    try {
      const price = hourly(aws ? "aws" : "gcp", type, !aws && after["scheduling"]?.[0]?.["provisioning_model"] === "SPOT", gigabytes);
      if (!Number.isFinite(price)) throw new Error("the price of its disk can't be told");
      sum += price;
    } catch (error) { say((error as Error).message); }
    const worker = servers(wish)[0]!.type === type;
    if (worker && !(aws ? wish.metal || after["cpu_options"]?.[0]?.["nested_virtualization"] === "enabled" : after["advanced_machine_features"]?.[0]?.["enable_nested_virtualization"] === true)) say("has no nested virtualization, so no machine could run on it");
  }
  if (Math.abs(sum - perHour(wish)) > 1e-6) found.push(`it would cost ${dollars(sum)} an hour, and ${dollars(perHour(wish))} was said`);
  for (const [name, { after_sensitive }] of Object.entries(plan.output_changes ?? {})) if (after_sensitive !== false) found.push(`the output ${name} is a secret`);
  if (secret.test(JSON.stringify(plan))) found.push("a secret is written in it");
  return found;
}

/** Why a part may not go: what it is part of isn't in the plan, or doesn't carry this id. */
const strays = ({ type }: Change, row: Row, { resource_changes = [] }: Plan, id: string, mark: string | undefined): string[] => (wholes[type] ?? []).flatMap(([names, whole, by]) => {
  const named = String(row[names] ?? "").replace(/^b\//, ""); // Google's provider writes a bucket as b/NAME there
  const found = named !== "" && resource_changes.some((each) => each.type === whole && each.change.before?.[by] === named && !unlabelled(each, each.change.before, id, mark));
  return found ? [] : [`is part of no ${whole} of ${id}`];
});

/** Everything about a removal that forbids it: it may only remove, and only what carries this id and this mark, or is part of what does. */
export const wrongRemovals = (plan: Plan, id: string, mark: string | undefined): string[] => (plan.resource_changes ?? []).flatMap((each) => {
  const { actions, before } = each.change;
  if (same(actions, ["no-op"]) || same(actions, ["read"])) return [];
  if (!same(actions, ["delete"]) || !before) return [`${each.address} would be changed (${actions.join(", ")}), not removed`];
  const why = [unlabelled(each, before, id, mark) ?? [], strays(each, before, plan, id, mark)].flat();
  return why.length > 0 ? [`${each.address} ${why.join(", and ")}`] : [];
});

export const dollars = (amount: number): string => `$${amount.toFixed(amount < 1 ? 3 : 2)}`;
