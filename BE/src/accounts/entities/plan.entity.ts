import { Column, Entity, PrimaryColumn } from 'typeorm';

/**
 * An account's limits. One plan, "starter", exists from the start, with the
 * limits the migrations give it. PlansService reads them, checked (plan-limits.ts).
 */
@Entity('plans')
export class Plan {
  @PrimaryColumn({ type: 'text' })
  id: string;

  @Column({ type: 'text' })
  name: string;

  /** A PlanLimits object; parsePlanLimits checks it before use. */
  @Column({ type: 'jsonb' })
  limits: Record<string, unknown>;
}
