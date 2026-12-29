import { z } from 'zod';

export const ClassifierOutputSchema = z.object({
  category: z.enum(['bug', 'feature', 'question', 'other']),
  reason: z.string().min(1).max(400),
});

export const RerankerOutputSchema = z.object({
  ranked: z
    .array(
      z.object({
        number: z.number().int().positive(),
        score: z.number().min(0).max(1),
        reason: z.string().min(1).max(300),
      }),
    )
    .max(5),
});

export const DrafterOutputSchema = z.object({
  reply: z.string().min(1).max(2000),
  claims: z
    .array(
      z.object({
        claim: z.string().min(1).max(400),
        citedIssueNumber: z.number().int().positive().optional(),
        quotedText: z.string().max(300).optional(),
      }),
    )
    .max(10),
});

export const CriticOutputSchema = z.object({
  approved: z.boolean(),
  issues: z.array(z.string().max(300)).max(5),
});

export type ClassifierOutput = z.infer<typeof ClassifierOutputSchema>;
export type RerankerOutput = z.infer<typeof RerankerOutputSchema>;
export type DrafterOutput = z.infer<typeof DrafterOutputSchema>;
export type CriticOutput = z.infer<typeof CriticOutputSchema>;

export const TriageRequestSchema = z.object({
  url: z.string().min(1).max(512),
});
