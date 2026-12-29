import { useCallback, useState } from 'react';
import { Navigate, useLocation, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { useAuth } from '../lib/auth';
import { NOT_911, useChatMe, useChatPeople, useConversations } from '../lib/chat';
import { ConversationPane } from '../components/chat/conversation';
import { NewChannel, NewMessage, OpenChannels } from '../components/chat/dialogs';
import { ConversationList } from '../components/chat/list';
import { ChatSettingsCard } from '../components/chat/settings';
import { Button, Card, cx, EmptyState, ErrorNote, LoadingBlock, PageHeader } from '../components/ui';

/**
 * Team chat: the list of conversations, and the one that is open.
 *
 * On a phone one or the other, each with an address of its own, so that the
 * browser's Back button does what it does everywhere.
 */
export function Chat() {
  const { user } = useAuth();
  const { me, error } = useChatMe();
  const { conversationId } = useParams();
  const open = Number(conversationId) || 0;
  const on = Boolean(me?.enabled);
  const list = useConversations(on);
  const people = useChatPeople(on);
  const [params] = useSearchParams();
  const at = Number(params.get('m')) || null;
  const { key: asked } = useLocation();
  const navigate = useNavigate();
  const [making, setMaking] = useState<'message' | 'channel' | 'browse' | null>(null);
  const close = useCallback(() => setMaking(null), []);
  const gone = useCallback(() => navigate('/chat', { replace: true }), [navigate]);

  // Whoever looks after the account has no part in its conversations.
  if (user?.is_staff) return <Navigate to="/settings?tab=calls" replace />;
  const header = <PageHeader title="Chat" subtitle="Write to the people on your account" className={cx('!mb-4', open && on && 'max-md:hidden')} />;
  if (!me) return <>{header}{error ? <ErrorNote error={error} /> : <LoadingBlock />}</>;
  if (!me.enabled) {
    return (
      <>
        {header}
        {me.allowed && me.can_set_up ? (
          <ChatSettingsCard tenantId={user!.tenant_id!} />
        ) : (
          <Card><EmptyState title="Chat is not turned on for this account" hint={me.allowed ? 'An administrator of your account can turn it on.' : undefined} /></Card>
        )}
      </>
    );
  }

  const c = list.data?.find((x) => x.id === open);
  return (
    <>
      {header}
      {/* On a phone the conversation takes the page, and the heading above is not shown: still there to be read out. */}
      {open > 0 && <h1 className="sr-only md:hidden">Chat{c && `: ${c.kind === 'channel' ? '#' : ''}${c.title}`}</h1>}
      <ErrorNote error={list.error} />
      <Card className={cx('flex overflow-hidden', open ? 'h-[calc(100dvh-6.5rem)] md:h-[calc(100dvh-11.5rem)]' : 'h-[calc(100dvh-11.5rem)]', 'min-h-104')}>
        <div className={cx('w-full shrink-0 flex-col md:flex md:w-72 md:border-r md:border-slate-200 lg:w-80 dark:md:border-neutral-800', open ? 'hidden' : 'flex')}>
          {list.data ? (
            <ConversationList me={me} all={list.data} onMessage={() => setMaking('message')} onChannel={() => setMaking('channel')} onBrowse={() => setMaking('browse')} />
          ) : <LoadingBlock />}
          {/* Beside a conversation it is under the place to type. */}
          <p className={cx('border-t border-slate-200 px-3 py-2 text-xs font-medium text-slate-600 dark:border-neutral-800 dark:text-neutral-300', open && 'md:hidden')}>{NOT_911}</p>
        </div>
        {open ? (
          c ? (
            <ConversationPane key={c.id} c={c} me={me} people={people.data ?? []} at={at} asked={asked} onGone={gone} />
          ) : (
            <div className="flex-1">
              {list.isPending || list.isFetching ? <LoadingBlock /> : (
                <EmptyState
                  title="There is no such conversation, or you are not in it"
                  hint="Somebody who is can add you."
                  action={<Button onClick={gone}>Back to the list</Button>}
                />
              )}
            </div>
          )
        ) : (
          <div className="hidden flex-1 items-center justify-center md:flex">
            <EmptyState title="Choose a conversation" hint="Or write to somebody new." action={<Button variant="primary" onClick={() => setMaking('message')}>New message</Button>} />
          </div>
        )}
      </Card>
      {making === 'message' && <NewMessage me={me} people={people.data} onClose={close} />}
      {making === 'channel' && <NewChannel me={me} people={people.data} onClose={close} />}
      {making === 'browse' && <OpenChannels onClose={close} />}
    </>
  );
}
