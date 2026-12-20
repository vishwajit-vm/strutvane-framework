import { Model } from '../../../../../../src/database/index.ts'

/** Data every team shares (`{ global: true }`): the role map's in-team wildcard must not reach it. */
export class Country extends Model('countries', { fillable: ['code'] }) {}
