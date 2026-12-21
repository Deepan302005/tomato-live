import { InferSchemaType, Schema, model } from 'mongoose';

export const OFFER_STATUSES = ['PENDING', 'ACCEPTED', 'EXPIRED', 'CANCELLED'] as const;

const offerSchema = new Schema(
  {
    orderId: { type: Schema.Types.ObjectId, ref: 'Order', required: true },
    riderId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    status: { type: String, enum: OFFER_STATUSES, default: 'PENDING', required: true },
    distanceKm: Number,
    expiresAt: { type: Date, required: true },
    acceptedAt: Date,
  },
  { timestamps: true },
);

// A rider is never offered the same order twice.
offerSchema.index({ orderId: 1, riderId: 1 }, { unique: true });
offerSchema.index({ riderId: 1, status: 1, expiresAt: 1 });

export type OfferLean = InferSchemaType<typeof offerSchema>;
export const Offer = model('Offer', offerSchema);
