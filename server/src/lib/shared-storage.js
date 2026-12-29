import fs from 'node:fs';
import path from 'node:path';
import { clusterEnabled } from './cluster.js';

/**
 * Media that more than one node has to be able to read.
 *
 * Recordings, voicemail and fax images are files, and the failure when they
 * are not shared is the nastiest kind: **per file, and invisible**. Node A
 * writes a recording to its own disk; a customer clicks play; the balancer
 * sends that request to node B; node B looks in its own directory, finds
 * nothing, and reports the recording missing. Half the library plays and half
 * does not, depending on which node answered, and nothing in a log says why.
 *
 * ---------------------------------------------------------------------------
 * Why this is a check and not a storage driver
 * ---------------------------------------------------------------------------
 *
 * The obvious fix is an object-storage backend -- S3, and read through it from
 * anywhere. It is the wrong fix here, and the reason is worth stating because
 * it is not obvious until you look at who writes the files.
 *
 * **Asterisk writes most of them, not the portal.** MixMonitor writes call
 * recordings; app_voicemail writes messages and greetings. Those are C
 * applications writing to a POSIX path in asterisk.conf. They cannot be
 * pointed at an object store, and no amount of code in this portal changes
 * that -- a driver here would cover the portal's own writes and leave every
 * file Asterisk produced exactly as unshared as before, while looking like the
 * problem had been solved.
 *
 * So the requirement is a filesystem both nodes and Asterisk can see: NFS, a
 * clustered filesystem, or replicated block storage. That is a deployment
 * decision, and what belongs in the code is the thing that catches it being
 * got wrong -- which is this.
 */

/** Every root that has to be reachable from whichever node answers. */
export function mediaRoots(env = process.env) {
  const here = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..');
  const data = path.join(here, 'data');
  const recordings = path.resolve(env.RECORDINGS_DIR || path.join(data, 'recordings'));
  return [
    { name: 'recordings', dir: recordings, writtenBy: 'Asterisk (MixMonitor) and the portal' },
    {
      name: 'voicemail',
      dir: path.resolve(env.VOICEMAIL_DIR || path.join(data, 'voicemail')),
      writtenBy: 'Asterisk (app_voicemail) and the portal',
    },
    {
      name: 'fax',
      dir: path.resolve(env.FAX_DIR || path.join(recordings, '..', 'fax')),
      writtenBy: 'the portal',
    },
    {
      name: 'recording archive',
      dir: path.resolve(env.RECORDING_ARCHIVE_DIR || path.join(recordings, '..', 'recordings-archive')),
      writtenBy: 'the portal',
      optional: true,
    },
    {
      // Beside the database, as services/chat-files.js has it.
      name: 'team chat files',
      dir: path.resolve(env.CHAT_MEDIA_DIR || path.join(path.dirname(path.resolve(env.DB_PATH || path.join(data, 'phonesystem.db'))), 'chat')),
      writtenBy: 'the portal',
      optional: true,
    },
  ];
}

/**
 * Does this look like storage another node can reach?
 *
 * There is no portable, reliable way to ask "is this a network filesystem"
 * from Node, and guessing wrong in either direction is worse than not
 * guessing. So this does not try to be clever: it asks whether the operator
 * has *said* the media is shared, and reports what it can see otherwise.
 *
 * MEDIA_SHARED=true is an acknowledgement, not a measurement. That is the
 * honest shape for it -- the person deploying knows whether they mounted NFS
 * and this process does not, and a check that pretends to detect it would be
 * trusted more than it deserves.
 *
 * What is measured is the useful half: whether the directory exists and is
 * writable at all. A media root that is missing or read-only is broken on one
 * node, never mind two, and that is worth catching either way.
 */
export function sharedStorageProblems(env = process.env) {
  const acknowledged = String(env.MEDIA_SHARED || '').toLowerCase() === 'true';
  const problems = [];
  const notes = [];

  for (const root of mediaRoots(env)) {
    let exists = false;
    let writable = false;
    try {
      exists = fs.statSync(root.dir).isDirectory();
      fs.accessSync(root.dir, fs.constants.W_OK);
      writable = true;
    } catch {
      // Reported below rather than thrown: a missing archive directory on a
      // deployment that does not archive is not a fault.
    }
    notes.push({ ...root, exists, writable });
  }

  if (clusterEnabled() && !acknowledged) {
    problems.push(
      'CLUSTER_ENABLED is on but MEDIA_SHARED is not set. Recordings, voicemail and fax images ' +
        'are files on disk, and Asterisk writes most of them itself -- so unless these roots are ' +
        'on storage every node and the switch can see (NFS, a clustered filesystem, replicated ' +
        'block), a recording written by one node is missing when the other answers. That failure ' +
        'is per file and silent. Mount shared storage, then set MEDIA_SHARED=true to say you have.',
    );
  }

  // A root that does not exist is only a fault when something writes to it.
  // The archive is optional, and chat's is made with the first file sent.
  for (const n of notes) {
    if (n.optional) continue;
    if (!n.exists) {
      problems.push(`The ${n.name} directory does not exist: ${n.dir} (written by ${n.writtenBy}).`);
    } else if (!n.writable) {
      problems.push(`The ${n.name} directory is not writable by this process: ${n.dir}.`);
    }
  }

  return { acknowledged, problems, roots: notes };
}
