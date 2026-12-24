/**
 * The windows one part of a split audit measures (UI_AUDIT_PART=part/parts): every parts-th window. Neighbours in the catalogue are
 * views of one app and cost alike, so taking turns balances the parts (measured: within 3 %; consecutive slices differed by 20 %).
 */
export const auditPart=<T>(windows:T[],part:number,parts:number):T[]=>windows.filter((_,index)=>index%parts===part-1);
