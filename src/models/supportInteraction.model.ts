import { Schema, model } from 'mongoose';

const supportInteractionSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, required: true },
    orderId: { type: Schema.Types.ObjectId },
    question: { type: String, required: true },
    intent: { type: String },
    source: { type: String, enum: ['llm', 'fallback'], required: true },
    fallbackReason: String,
    delayReason: String,
    isLate: Boolean,
    answer: String,
  },
  { timestamps: true },
);
supportInteractionSchema.index({ delayReason: 1, createdAt: -1 });
supportInteractionSchema.index({ userId: 1, createdAt: -1 });

export const SupportInteraction = model('SupportInteraction', supportInteractionSchema);
