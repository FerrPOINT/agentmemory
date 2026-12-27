import { z } from "zod";

export const experienceKind = z.enum(["observation", "hypothesis", "confirmed_decision"]);
export const experienceTopic = z.enum([
  "business_rule", "domain_finding", "architecture_decision", "implementation_pattern",
  "defect_resolution", "review_finding", "regression", "operational_lesson",
]);
export const experienceRole = z.enum([
  "project_manager", "analyst", "architect", "developer", "reviewer", "tester", "devops",
]);
export type ExperienceRole = z.infer<typeof experienceRole>;
export type ExperienceTopic = z.infer<typeof experienceTopic>;

export const experienceNote = z.strictObject({
  kind: experienceKind,
  topic: experienceTopic,
  summary: z.string().min(1).max(4096),
  reason: z.string().min(1).max(2048),
  conditions: z.string().min(1).max(2048),
  component: z.string().min(1).max(256),
});

export const experienceAssignment = z.strictObject({
  task_id: z.uuid(), assignment_id: z.uuid(), assignment_version: z.number().int().positive(),
  role: experienceRole, stage: z.string().min(1), title: z.string().min(1),
  component: z.string().nullable(), requirement_revision: z.number().int().positive().nullable(),
  goal: z.string().nullable(),
});
export type ExperienceAssignment = z.infer<typeof experienceAssignment>;

export const experienceFilters = z.strictObject({
  role: z.union([experienceRole, z.literal("human")]).optional(),
  stage: z.string().min(1).max(128).optional(),
  topic: experienceTopic.optional(),
  component: z.string().min(1).max(256).optional(),
});
