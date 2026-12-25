import type { Org } from "./org";

/**
 * 조직마다의 서비스 묶음을 찾는 곳. 조직이 하나인 동안은 부팅 때 만든 묶음 하나이고, 그 밖의 조직은 던진다 — 없는 조직이 기본 조직의
 * 것을 말없이 보게 두지 않는다
 */
export type Orgs = {
  readonly default: Org;
  get(orgId: string): Org;
  /** 그 연결(Gateway·러너 토큰)의 조직 — 어댑터는 연결 id 만 안다. 조직이 하나인 동안은 늘 기본 조직이다 */
  ofConnection(connectionId: string): Org;
  add(org: Org): void;
};

export function createOrgs(defaultOrgId: string): Orgs {
  const all = new Map<string, Org>();
  const get = (orgId: string): Org => {
    const org = all.get(orgId);
    if (!org) throw new Error(`no such org: ${orgId}`);
    return org;
  };
  return {
    get default() {
      return get(defaultOrgId);
    },
    get,
    ofConnection: () => get(defaultOrgId),
    add: (org) => void all.set(org.orgId, org),
  };
}
