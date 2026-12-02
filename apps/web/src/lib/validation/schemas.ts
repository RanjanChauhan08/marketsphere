import { z } from 'zod';

/** Client-side checks for fast feedback. The API validates everything again; these are not security controls. */
export const loginSchema = z.object({
  email: z.string().trim().toLowerCase().min(1, 'Email is required.').email('Enter a valid email address.'),
  password: z.string().min(1, 'Password is required.'),
});
export const otpSchema = z.object({
  code: z
    .string()
    .trim()
    .regex(/^\d{6}$/, 'Enter the 6-digit code.'),
});

export const signUpSchema = z.object({
  name: z.string().trim().min(2, 'Enter your name.').max(120),
  email: z.string().trim().toLowerCase().min(1, 'Email is required.').email('Enter a valid email address.'),
  password: z
    .string()
    .min(12, 'Use at least 12 characters.')
    .regex(/[a-z]/, 'Add a lowercase letter.')
    .regex(/[A-Z]/, 'Add an uppercase letter.')
    .regex(/\d/, 'Add a number.'),
  accountType: z.enum(['customer', 'seller']),
});

export const addressSchema = z.object({
  name: z.string().trim().min(2, 'Enter the recipient’s name.').max(80),
  line1: z.string().trim().min(3, 'Enter the street address.').max(120),
  line2: z.string().trim().max(120).optional(),
  city: z.string().trim().min(2, 'Enter the city.').max(60),
  state: z.string().trim().min(2, 'Enter the state.').max(60),
  pincode: z.string().regex(/^[1-9][0-9]{5}$/, 'Enter a 6-digit PIN code.'),
  phone: z
    .string()
    .trim()
    .regex(/^\+[0-9]{8,15}$/, 'Use international format, e.g. +919800000000.'),
});

/** SandPay sandbox test cards (no real card numbers are accepted anywhere in MarketSphere). */
export const TEST_CARDS = [
  { number: '4242424242424242', label: 'Succeeds' },
  { number: '4000000000000002', label: 'Declined' },
  { number: '4000000000009995', label: 'Insufficient funds' },
  { number: '4000000000000259', label: 'Succeeds after a short delay' },
] as const;
export const cardSchema = z.object({
  cardNumber: z
    .string()
    .transform((v) => v.replace(/[\s-]/g, ''))
    .pipe(z.string().regex(/^\d{16}$/, 'Enter the 16-digit test card number.')),
  expMonth: z.coerce.number().int().min(1, '1–12').max(12, '1–12'),
  expYear: z.coerce.number().int().min(2025, 'Enter a future year.').max(2100),
  cvc: z.string().regex(/^\d{3,4}$/, '3 or 4 digits.'),
});

const rupees = z.coerce.number({ invalid_type_error: 'Enter an amount.' }).positive('Must be more than ₹0.').max(1_000_000, 'Too large.');
export const toCents = (rupeesValue: number) => Math.round(rupeesValue * 100);

export const skuFormSchema = z.object({
  skuCode: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z0-9][A-Z0-9-]{1,39}$/, '2–40 letters, digits or hyphens.'),
  price: rupees,
  attributes: z.string().max(200).optional(),
});
export const productFormSchema = z.object({
  title: z.string().trim().min(3, 'At least 3 characters.').max(140),
  brand: z.string().trim().max(60).optional(),
  categoryId: z.string().uuid('Choose a category.'),
  description: z.string().trim().max(5000).optional(),
  skus: z.array(skuFormSchema).min(1, 'Add at least one variant.'),
});

/** "color: Black, size: M" -> { color: 'Black', size: 'M' } */
export function parseAttributes(text: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (text ?? '').split(',')) {
    const [k, ...v] = part.split(':');
    if (k?.trim() && v.join(':').trim()) out[k.trim().toLowerCase()] = v.join(':').trim();
  }
  return out;
}

export const onboardingSchema = z.object({
  legalName: z.string().trim().min(2, 'Enter the registered business name.').max(120),
  displayName: z.string().trim().min(2, 'Enter the shop name.').max(60),
  slug: z
    .string()
    .trim()
    .toLowerCase()
    .regex(/^[a-z0-9]+(-[a-z0-9]+)*$/, 'Lowercase letters, digits and single hyphens.'),
  gstin: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][0-9A-Z]Z[0-9A-Z]$/, '15-character GSTIN (synthetic).'),
  supportEmail: z.string().trim().email('Enter a valid email address.'),
  payoutAccountLast4: z.string().regex(/^[0-9]{4}$/, 'Last 4 digits only.'),
});

export const discountFormSchema = z
  .object({
    code: z
      .string()
      .trim()
      .toUpperCase()
      .regex(/^[A-Z0-9]{4,20}$/, '4–20 letters or digits.'),
    description: z.string().trim().min(3, 'Describe the offer.').max(200),
    kind: z.enum(['percent', 'fixed', 'free_shipping']),
    value: z.coerce.number().min(0),
    minSubtotal: z.coerce.number().min(0).default(0),
    maxRedemptions: z.union([z.literal(''), z.coerce.number().int().positive()]).optional(),
  })
  .superRefine((v, ctx) => {
    if (v.kind === 'percent' && (v.value <= 0 || v.value > 90))
      ctx.addIssue({ code: 'custom', path: ['value'], message: 'Percent must be 0.01–90.' });
    if (v.kind === 'fixed' && v.value < 1) ctx.addIssue({ code: 'custom', path: ['value'], message: 'At least ₹1.' });
  });

export const reviewFormSchema = z.object({
  rating: z.coerce.number().int().min(1, 'Choose 1–5 stars.').max(5, 'Choose 1–5 stars.'),
  title: z.string().trim().min(3, 'At least 3 characters.').max(120),
  body: z.string().trim().min(10, 'Write at least 10 characters.').max(2000),
});

export const returnFormSchema = z.object({
  quantity: z.coerce.number().int().min(1),
  reason: z.enum(['damaged', 'wrong_item', 'not_as_described', 'changed_mind', 'other'], {
    errorMap: () => ({ message: 'Choose a reason.' }),
  }),
  details: z.string().trim().max(1000).optional(),
});

export const caseFormSchema = z.object({
  kind: z.enum(['question', 'delivery', 'refund', 'dispute']),
  orderId: z.string().optional(),
  subject: z.string().trim().min(3, 'Add a subject.').max(140),
  message: z.string().trim().min(5, 'Tell us a little more.').max(2000),
});

export const stockMoveSchema = z.object({
  kind: z.enum(['receive', 'adjust', 'damage']),
  quantity: z.coerce
    .number({ invalid_type_error: 'Enter a number.' })
    .int('Whole units.')
    .refine((v) => v !== 0, 'Cannot be zero.'),
  reason: z.string().trim().min(3, 'Give a reason (e.g. the delivery note).').max(200),
});
