import { HydratedDocument, InferSchemaType, Schema, model } from 'mongoose';

const locationSchema = new Schema({ lat: { type: Number, required: true }, lng: { type: Number, required: true } }, { _id: false });

const userSchema = new Schema(
  {
    name: { type: String, required: true, trim: true, maxlength: 120 },
    email: { type: String, required: true, unique: true, lowercase: true, trim: true },
    passwordHash: { type: String, required: true },
    role: { type: String, enum: ['customer', 'restaurant', 'rider', 'admin'], required: true, index: true },
    /** riders: max simultaneous active orders */
    capacity: { type: Number, min: 1, max: 20 },
    /** restaurants: pickup location; customers: default delivery location */
    location: { type: locationSchema },
  },
  { timestamps: true },
);

export type UserDoc = HydratedDocument<InferSchemaType<typeof userSchema>>;
export const User = model('User', userSchema);
