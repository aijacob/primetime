// Roles, lowest first. Kept apart from auth.js so any module can check them without pulling in sign-in code.
export const ROLES = ['viewer', 'editor', 'admin', 'owner'];
export const rank = (r) => ROLES.indexOf(r);
export const atLeast = (user, role) => !!user && rank(user.role) >= rank(role);
