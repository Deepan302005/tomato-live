import { Schema, model } from 'mongoose';

const paymentEventSchema = new Schema(
  {
    eventId: { type: String, required: true },
    type: { type: String, required: true },
    orderId: { type: Schema.Types.ObjectId },
    amount: Number,
    state: { type: String, enum: ['PROCESSING', 'PROCESSED', 'REJECTED'], default: 'PROCESSING' },
    outcome: { type: String }, // short machine-readable result, replayed to duplicates
    httpStatus: Number,
    receivedAt: { type: Date, default: Date.now },
  },
  { timestamps: true },
);
paymentEventSchema.index({ eventId: 1 }, { unique: true });

export const PaymentEvent = model('PaymentEvent', paymentEventSchema);
