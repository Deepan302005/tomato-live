import { HydratedDocument, InferSchemaType, Schema, Types, model } from 'mongoose';

export const ORDER_STATUSES = ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];
export const PAYMENT_STATUSES = ['UNPAID', 'PAID', 'FAILED'] as const;
export const DISPATCH_STATUSES = ['NONE', 'SEARCHING', 'OFFERED', 'ASSIGNED', 'FAILED', 'CANCELLED'] as const;
/** statuses in which an assigned rider occupies one capacity slot */
export const ACTIVE_RIDER_STATUSES: OrderStatus[] = ['ACCEPTED', 'READY', 'PICKED_UP'];
/** statuses in which an order can still be (re)dispatched */
export const DISPATCHABLE_STATUSES: OrderStatus[] = ['ACCEPTED', 'READY'];

const pointSchema = new Schema({ lat: { type: Number, required: true }, lng: { type: Number, required: true } }, { _id: false });

const itemSchema = new Schema(
  {
    name: { type: String, required: true, maxlength: 200 },
    quantity: { type: Number, required: true, min: 1, max: 100 },
    price: { type: Number, min: 0 },
  },
  { _id: false },
);

const historySchema = new Schema(
  {
    status: { type: String, enum: ORDER_STATUSES, required: true },
    at: { type: Date, required: true },
    by: { type: String },
  },
  { _id: false },
);

const orderSchema = new Schema(
  {
    customerId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    restaurantId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    items: { type: [itemSchema], default: [] },
    total: { type: Number, required: true, min: 0 },
    currency: { type: String, default: 'INR' },
    status: { type: String, enum: ORDER_STATUSES, default: 'PLACED', required: true },
    history: { type: [historySchema], default: [] },

    pickup: { type: pointSchema, required: true },
    dropoff: { type: pointSchema, required: true },

    paymentStatus: { type: String, enum: PAYMENT_STATUSES, default: 'UNPAID' },
    paidAt: Date,
    refundRequired: { type: Boolean, default: false },

    // Idempotent creation
    idempotencyKey: { type: String },
    requestHash: { type: String },

    // Dispatch / assignment. `riderSlot` (0..capacity-1) is the capacity-enforcement device:
    // a partial unique index on (riderId, riderSlot) makes over-allocation impossible at the DB level.
    riderId: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    riderSlot: { type: Number },
    assignedAt: Date,
    dispatchStatus: { type: String, enum: DISPATCH_STATUSES, default: 'NONE' },
    dispatchAttempts: { type: Number, default: 0 },
    dispatchSeq: { type: Number, default: 0 },
    dispatchHeartbeatAt: Date,
    dispatchNextRetryAt: Date,
    dispatchExhaustedAt: Date,
    /** The single outstanding offer for this order (compare-and-set arbiter for accept/expire). */
    currentOffer: {
      type: new Schema(
        {
          offerId: { type: Schema.Types.ObjectId, required: true },
          riderId: { type: Schema.Types.ObjectId, required: true },
          expiresAt: { type: Date, required: true },
        },
        { _id: false },
      ),
      default: null,
    },

    cancelReason: String,
    cancelledBy: String,
    promisedAt: Date,
    acceptedAt: Date,
    readyAt: Date,
    pickedUpAt: Date,
    deliveredAt: Date,
  },
  { timestamps: true },
);

orderSchema.index({ customerId: 1, createdAt: -1 });
orderSchema.index({ restaurantId: 1, status: 1, createdAt: -1 });
orderSchema.index({ status: 1, dispatchStatus: 1, dispatchHeartbeatAt: 1 });
orderSchema.index({ 'currentOffer.expiresAt': 1 }, { sparse: true });
// One idempotency key per customer.
orderSchema.index(
  { customerId: 1, idempotencyKey: 1 },
  { unique: true, partialFilterExpression: { idempotencyKey: { $type: 'string' } }, name: 'uniq_customer_idem_key' },
);
// Capacity: a rider can never hold the same slot twice => never more than `capacity` active orders.
orderSchema.index(
  { riderId: 1, riderSlot: 1 },
  { unique: true, partialFilterExpression: { riderSlot: { $type: 'number' } }, name: 'uniq_rider_slot' },
);

export type OrderDoc = HydratedDocument<InferSchemaType<typeof orderSchema>>;
export type OrderLean = InferSchemaType<typeof orderSchema> & { _id: Types.ObjectId; createdAt: Date; updatedAt: Date };
export const Order = model('Order', orderSchema);
