import { z } from 'zod';
import { describeZodIssues } from '../schemas.js';

// The shapes drivers.uber.com's earnings RPCs answer with, as the Task 4
// spike recorded them (workspace research/web-capture-transport.md). Every
// object is LOOSE: unknown keys pass through untouched, so a new field Uber
// adds never breaks a pull; a field this code READS that goes missing or
// changes type refuses by name, so shape drift fails loudly at the boundary
// instead of landing as a zero in the store. The raw bodies are the driver's
// real earnings and never enter git; tests use synthetic fixtures.

// --- the RPC envelope ---

/** Every endpoint answers HTTP 200 with `{status, data}`; a failure (rate
 * limit, bad argument) is `status: "failure"` with the message in `data`.
 * The bot defense answers HTTP 403 with a failure that has NO data and a
 * `metadata.botdefense` block instead (seen 2026-10-12 after 28 trip cards
 * at 1.5 s): typed here so the client can name it, never a shape error. */
const RpcFailureSchema = z.looseObject({
  status: z.literal('failure'),
  data: z.looseObject({ message: z.string(), code: z.string() }).nullish(),
  metadata: z
    .looseObject({
      botdefense: z.looseObject({ state: z.string(), url: z.string() }).optional(),
    })
    .nullish(),
});

const RpcSuccessSchema = z.looseObject({ status: z.literal('success'), data: z.unknown() });

const RpcEnvelopeSchema = z.discriminatedUnion('status', [RpcSuccessSchema, RpcFailureSchema]);
export type RpcEnvelope = z.infer<typeof RpcEnvelopeSchema>;

function rejected(endpoint: string, error: z.ZodError): Error {
  return new Error(`${endpoint} response rejected: ${describeZodIssues(error)}`);
}

/** Classify one RPC body as success or failure; anything else is refused
 * naming the endpoint, so the caller can decide retry vs refusal. */
export function parseRpcEnvelope(body: unknown, endpoint: string): RpcEnvelope {
  const result = RpcEnvelopeSchema.safeParse(body);
  if (!result.success) throw rejected(endpoint, result.error);
  return result.data;
}

// --- getWebActivityFeed ---

const epochSeconds = z.number().int().nonnegative();
/** The site's money text: "$18.01", "$1,150.88". */
const formattedDollars = z.string().regex(/^\$\d[\d,]*\.\d{2}$/, 'expected "$N.NN"');

const FeedActivityTypeSchema = z.enum(['TRIP', 'CT', 'MISC', 'QUEST']);
export type FeedActivityType = z.infer<typeof FeedActivityTypeSchema>;

const FeedActivityStatusSchema = z.enum([
  'COMPLETED',
  'DRIVER_CANCELED',
  'CANCELED',
  'UNFULFILLED',
]);
export type FeedActivityStatus = z.infer<typeof FeedActivityStatusSchema>;

/** The site's row and trip ids are RFC 4122 uuids; the raw capture names a
 * file after one, so nothing else may pass here. */
const uuidText = z
  .string()
  .regex(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i, 'expected a uuid');

/** One feed row. `breakdownDetails` is null on every cancel and on untipped
 * rows; `tripMetaData` and `status` are null on MISC and QUEST rows. A QUEST
 * row is a Quest's marker (its progress, or its amount once earned); the
 * Quest's pay is a MISC row of its own. */
export const FeedActivitySchema = z.looseObject({
  uuid: uuidText,
  recognizedAt: epochSeconds,
  activityTitle: z.string(),
  formattedTotal: formattedDollars,
  routing: z.unknown().nullable(),
  breakdownDetails: z
    .looseObject({
      formattedTip: z.string().nullable(),
      formattedSurge: z.string().nullable(),
    })
    .nullable(),
  tripMetaData: z
    .looseObject({
      formattedDuration: z.string(),
      formattedDistance: z.string(),
      pickupAddress: z.string(),
      dropOffAddress: z.string(),
      mapUrl: z.string().nullable().optional(),
    })
    .nullable(),
  type: FeedActivityTypeSchema,
  status: FeedActivityStatusSchema.nullable(),
});
export type FeedActivity = z.infer<typeof FeedActivitySchema>;

/** One page of the feed; the end of the list is `activities: null` with
 * `hasMoreData: false`. The next page's body must keep the week's dates
 * beside `nextCursor` (cursor-only is "Invalid start date"). */
const FeedPageSchema = z.looseObject({
  activities: z.array(FeedActivitySchema).nullable(),
  pagination: z.looseObject({
    hasMoreData: z.boolean(),
    nextCursor: z.string().nullable(),
  }),
  isBeforeCutoff: z.boolean().optional(),
});
export type FeedPage = z.infer<typeof FeedPageSchema>;

export function parseFeedPage(data: unknown): FeedPage {
  const result = FeedPageSchema.safeParse(data);
  if (!result.success) throw rejected('getWebActivityFeed', result.error);
  return result.data;
}

// --- getTrip ---

const BreakdownLineSchema = z.looseObject({ label: z.string(), formattedValue: z.string() });

/** The earnings card nests "Base" under "Fare" one level deep. */
const BreakdownItemSchema = BreakdownLineSchema.extend({
  items: z.array(BreakdownLineSchema).nullable(),
});
export type BreakdownItem = z.infer<typeof BreakdownItemSchema>;

const ADDRESS_ROLES = ['PICKUP', 'DROPOFF'] as const;

/** The four component payloads the normalizer reads. A component carries its
 * payload under a key equal to its `type` ({type: "statTable", statTable:
 * {...}}); other component types (heroV2, image, header, divider, ...) pass
 * through untyped. */
const READ_COMPONENT_PAYLOADS = {
  statTable: z.looseObject({
    stats: z.array(z.looseObject({ label: z.string(), value: z.string() })),
  }),
  addressBlockV2: z.looseObject({
    addresses: z.array(z.looseObject({ address: z.string(), type: z.enum(ADDRESS_ROLES) })),
  }),
  statListItemV2: z.looseObject({
    label: z.string(),
    icon: z.looseObject({ iconType: z.string() }).nullable(),
  }),
  breakdownListV2: z.looseObject({ items: z.array(BreakdownItemSchema) }),
} as const;
type ReadComponentType = keyof typeof READ_COMPONENT_PAYLOADS;
const READ_COMPONENT_TYPES = Object.keys(READ_COMPONENT_PAYLOADS) as ReadComponentType[];

function isReadComponentType(type: string): type is ReadComponentType {
  return READ_COMPONENT_TYPES.some((known) => known === type);
}

const TripComponentSchema = z
  .looseObject({
    type: z.string(),
    statTable: READ_COMPONENT_PAYLOADS.statTable.optional(),
    addressBlockV2: READ_COMPONENT_PAYLOADS.addressBlockV2.optional(),
    statListItemV2: READ_COMPONENT_PAYLOADS.statListItemV2.optional(),
    breakdownListV2: READ_COMPONENT_PAYLOADS.breakdownListV2.optional(),
  })
  .superRefine((component, context) => {
    // A read type whose payload key is missing is shape drift, not an
    // optional field: refuse it by the key's name.
    if (isReadComponentType(component.type) && component[component.type] === undefined) {
      context.addIssue({
        code: 'custom',
        path: [component.type],
        message: `expected the ${component.type} payload on a ${component.type} component`,
      });
    }
  });
export type TripComponent = z.infer<typeof TripComponentSchema>;

const TripCardCardSchema = z.looseObject({
  type: z.string(),
  components: z.array(TripComponentSchema),
});
export type TripCardCard = z.infer<typeof TripCardCardSchema>;

const TripLegSchema = z.looseObject({
  uuid: z.string(),
  requestedAt: epochSeconds,
  pickupAddress: z.string(),
  dropoffAddress: z.string(),
  status: z.string(),
  legName: z.string(),
});
export type TripLeg = z.infer<typeof TripLegSchema>;

/** The trip detail: the rendered cards plus the metadata the normalizer
 * keys on (leg count, settled status, request time). */
export const TripCardSchema = z.looseObject({
  cards: z.array(TripCardCardSchema),
  metadata: z.looseObject({
    tripLegCount: z.number().int().nonnegative(),
    formattedTotal: z.string(),
    requestedAt: epochSeconds,
    statusType: z.string(),
    timeZone: z.string(),
    uuid: z.string(),
    legs: z.array(TripLegSchema),
  }),
});
export type TripCard = z.infer<typeof TripCardSchema>;

export function parseTripCard(data: unknown): TripCard {
  const result = TripCardSchema.safeParse(data);
  if (!result.success) throw rejected('getTrip', result.error);
  return result.data;
}

// --- getStatementHistory / getStatementPDF ---

/** The history serves its epochs as digit STRINGS ("1780300800"). */
const epochText = z.string().regex(/^\d+$/, 'expected an epoch as digits');

export const StatementSummarySchema = z.looseObject({
  startAt: epochText,
  endAt: epochText,
  token: z.string().min(1),
  formattedStartAt: z.string(),
  formattedEndAt: z.string(),
  requiresAsync: z.boolean(),
});
export type StatementSummary = z.infer<typeof StatementSummarySchema>;

const StatementHistorySchema = z.looseObject({
  statementSummary: z.array(StatementSummarySchema),
  isBeforeCutoff: z.boolean().optional(),
});
export type StatementHistory = z.infer<typeof StatementHistorySchema>;

export function parseStatementHistory(data: unknown): StatementHistory {
  const result = StatementHistorySchema.safeParse(data);
  if (!result.success) throw rejected('getStatementHistory', result.error);
  return result.data;
}

/** The weekly statement is served as a PDF, base64 inside the JSON (Task 4:
 * `getStatementNeptune` is not callable from the web RPC). */
const StatementPdfSchema = z.looseObject({
  statementPdfBase64: z.string().min(1),
  token: z.string(),
});
export type StatementPdf = z.infer<typeof StatementPdfSchema>;

export function parseStatementPdf(data: unknown): StatementPdf {
  const result = StatementPdfSchema.safeParse(data);
  if (!result.success) throw rejected('getStatementPDF', result.error);
  return result.data;
}
