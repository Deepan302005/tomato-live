import { z, ZodTypeAny } from 'zod';
import { Errors } from './errors';

/** Parse with Zod; throws the consistent VALIDATION_ERROR envelope on failure. */
export function parse<T extends ZodTypeAny>(schema: T, data: unknown): z.output<T> {
  const r = schema.safeParse(data);
  if (!r.success) {
    throw Errors.validation(
      r.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message, code: i.code })),
    );
  }
  return r.data;
}

export const objectId = z.string().regex(/^[a-f0-9]{24}$/i, 'must be a 24-character hex id');

export const latSchema = z.coerce.number().min(-90).max(90);
export const lngSchema = z.coerce.number().min(-180).max(180);
export const pointSchema = z.object({ lat: latSchema, lng: lngSchema });
export type Point = z.infer<typeof pointSchema>;
