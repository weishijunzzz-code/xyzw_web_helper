export function ownsToken(db, userId, tokenId) {
  return typeof tokenId === 'string' && tokenId.length > 0 && Boolean(db.getToken(tokenId, userId));
}

// Validate an entire selection before a caller changes any account state.
export function validateOwnedTokenIds(db, userId, tokenIds) {
  if (!Array.isArray(tokenIds) || tokenIds.some(id => typeof id !== 'string' || !id)) {
    return { status: 400, error: 'tokenIds must be an array of account IDs' };
  }
  if (tokenIds.some(id => !ownsToken(db, userId, id))) {
    return { status: 404, error: 'not found' };
  }
  return null;
}
