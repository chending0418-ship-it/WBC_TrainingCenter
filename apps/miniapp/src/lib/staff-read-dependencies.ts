// Paths are for the current signed-in session. Query variants share the same write dependencies.
export function staffReadAffected(writePath: string, readPath: string): boolean {
  const read = readPath.split('?')[0];
  if (writePath === '/api/coach/me/avatar') return read === '/api/coach/me/schedule';
  const prefix = '/api/admin/';
  if (!writePath.startsWith(prefix) || !read.startsWith(prefix)) return false;
  const [write, id, field] = writePath.slice(prefix.length).split('/');
  const [resource, readId, readField] = read.slice(prefix.length).split('/');
  if (readField === 'conversion' && ['accounts','bookings','schedule','class-sessions','parents'].includes(write)) return true;
  if (write === 'class-sessions' && field === 'conversion')
    return ['schedule','classes','bookings','overview','accounts','parents','exports','users'].includes(resource);
  switch (write) {
    case 'internal-trainings':
      return resource === 'schedule' && /[?&]includeInternal=1(?:&|$)/.test(readPath);
    case 'announcements': return resource === 'announcements';
    case 'course-types':
      return resource === 'course-types';
    case 'registrations':
      return (resource === 'accounts' && readId === id) ||
        ['registrations', 'parents', 'users', 'overview', 'player-links','player-search'].includes(resource);
    case 'player-links':
      return ['player-links', 'parents'].includes(resource);
    case 'account-roles':
      return resource === 'account-roles' || resource === 'guardian-search' || resource === 'parents';
    case 'parents': {
      if (field === 'profile') {
        const player = /[?&]playerId=([^&]*)/.exec(readPath)?.[1];
        return (resource === 'parents' && (!readId || readId === id)) || (resource === 'accounts' && readId === id) ||
          (resource === 'player-links' && (!player || player === id)) ||
          ['users','player-search','registrations','bookings','classes','exports','schedule'].includes(resource);
      }
      return (resource === 'parents' && (!readId || readId === id)) || resource === 'player-search' ||
        (field === 'jersey' && resource === 'registrations');
    }
    case 'accounts':
      return field === 'ledger' && ((resource==='parents' && (!readId || readId===id)) || resource==='users' ||
        (resource === 'accounts' && readId === id && !readField));
    case 'schedule':
    case 'bookings':
      return id !== 'quote' && (['overview', 'bookings', 'accounts', 'users', 'parents', 'exports', 'classes', 'schedule'].includes(resource) ||
        (resource === 'coaches' && readField === 'slots'));
    case 'classes':
    case 'class-sessions':
    case 'class-templates':
      return ['exports', 'classes', 'schedule', 'class-templates', 'overview'].includes(resource) ||
        (resource === 'coaches' && readField === 'slots');
    case 'coaches':
      if (id === 'order') return (resource === 'coaches' && !readId) || resource === 'context';
      if (field === 'hours' || field === 'exceptions') {
        return resource === 'coaches' && readId === id && (readField === 'hours' || readField === 'slots');
      }
      return ['context', 'class-templates', 'exports', 'classes', 'schedule', 'bookings', 'overview', 'account-roles'].includes(resource) ||
        (resource === 'accounts' && readField === 'bookings') ||
        (resource === 'coaches' && (!readId || readId === id));
    default:
      return false;
  }
}
