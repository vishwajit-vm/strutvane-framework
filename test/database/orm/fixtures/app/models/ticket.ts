import { Model } from '../../../../../../src/database/index.ts'

/**
 * A team's ticket (`t.tenant()`), owned by a user (`owner_id` → users): the role-map suite's
 * resource without a class policy, so the role map decides (acceptance B-02).
 */
export class Ticket extends Model('tickets', { fillable: ['title'] }) {}
