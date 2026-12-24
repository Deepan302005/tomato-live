import { InferSchemaType, Schema, model } from 'mongoose';

export const OFFER_STATUSES = ['PENDING', 'ACCEPTED', 'EXPIRED', 'CANCELLED'] as const;

const offerSchema = new Schema(
  {
    orderId: { type: Schema.Types.ObjectId, ref: 'Order', required: true },
    riderId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    status: { type: String, enum: OFFER_STATUSES, default: 'PENDING', required: true },
    distanceKm: Number,
    expiresAt: { type: Date, required: true },
    expiredAt: Date,
    acceptedAt: Date,
  },
  { timestamps: true },
);

// At most ONE active PENDING offer per (orderId, riderId), while preserving historical EXPIRED rows for audit/cooldown.
offerSchema.index(
  { orderId: 1, riderId: 1 },
  { unique: true, partialFilterExpression: { status: 'PENDING' }, name: 'uniq_pending_order_rider' },
);
offerSchema.index({ orderId: 1, riderId: 1, createdAt: -1 }, { name: 'idx_offer_order_rider_history' });
offerSchema.index({ riderId: 1, status: 1, expiresAt: 1 });

export type OfferLean = InferSchemaType<typeof offerSchema>;
export const Offer = model('Offer', offerSchema);
