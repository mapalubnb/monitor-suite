// BNB verified implementations, checked 2026-12-02:
// old Portal 0xa2c2a8a883cc8a96d15837678908c46927797af9;
// Direct Launch Portal 0xb0daa34a75bf736a82d092982a4fcd8932d124d9.
// Names are target-scoped; this is not proof of current membership or identity.
export const DIRECT_LAUNCH_PORTAL = '0x000042108465206185a077edc3f3fd2b49060000';
export const CURVE_AUTH_PORTALS = Object.freeze([
  '0xe2ce6ab80874fa9fa2aae65d277dd6b8e65c9de0', DIRECT_LAUNCH_PORTAL,
]);
export const CURVE_AUTH_SIGNER_ROLE = '0x8ee04765c820c611e269de1cf54fca3a04499091ecf575d156e410e9dfb17af5';

export function curveAuthRoleName(role, address) {
  if (!CURVE_AUTH_PORTALS.includes(String(address).toLowerCase())) return role;
  const id = String(role).toLowerCase();
  if (id === CURVE_AUTH_SIGNER_ROLE) return '曲线授权签名角色（CURVE_AUTH_SIGNER_ROLE）';
  if (id === '0x' + '0'.repeat(64)) return '默认管理员（DEFAULT_ADMIN_ROLE）';
  return role;
}
