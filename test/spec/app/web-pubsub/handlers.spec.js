const { expect } = require('chai');
const createConnection = require('../../../../app/web-pubsub/connection');
const keys = require('../../../../app/web-pubsub/redis/keys');
const createHandlers = require('../../../../app/web-pubsub/service/handlers');
const createRouter = require('../../../../app/web-pubsub/router');

describe('web-pubsub.service.handlers', () => {
  const calls = [];
  const groupClient = {
    sendToAll: async (...args) => calls.push(['sendToAll', ...args])
  };
  const serviceClient = { group: () => groupClient };
  const activityService = {
    ttl: { activity: 3000 },
    redis: {
      set: async (...args) => {
        calls.push(['set', ...args]);
        return 'OK';
      }
    },
    addActivity: async (...args) => calls.push(['addActivity', ...args]),
    getActivityForCases: async () => [{ caseId: 'case-1', viewers: [], editors: [] }],
    refreshConnectionActivity: async () => null,
    removeConnectionActivity: async (...args) => calls.push(['removeConnectionActivity', ...args]),
    removeUserActivity: async (...args) => calls.push(['removeUserActivity', ...args])
  };

  beforeEach(() => {
    calls.length = 0;
  });

  function trackedConnection(initialRooms = [], trackedConnectionId = 'connection-1') {
    const connectionCalls = [];
    const rooms = new Set(initialRooms);
    const group = (room) => ({
      addConnection: async (groupConnectionId) => {
        connectionCalls.push(['addConnection', room, groupConnectionId]);
      },
      removeConnection: async (groupConnectionId) => {
        connectionCalls.push(['removeConnection', room, groupConnectionId]);
      }
    });
    const connection = createConnection({
      group,
      sendToConnection: async (...args) => connectionCalls.push(['sendToConnection', ...args])
    }, {
      connectionId: trackedConnectionId,
      states: { rooms: [...rooms] }
    });
    return { connection, connectionCalls };
  }

  it('sends case activity to the Web PubSub group and excludes the source connection', async () => {
    const handlers = createHandlers(activityService, serviceClient);

    await handlers.notify('case-1', {
      notificationId: 'notification-1',
      excludedConnectionId: 'connection-1'
    });

    expect(calls[0][0]).to.equal('set');
    expect(calls[1]).to.deep.equal([
      'sendToAll',
      { event: 'activity', data: [{ caseId: 'case-1', viewers: [], editors: [] }] },
      { excludedConnections: ['connection-1'] }
    ]);
  });

  it('broadcasts all known and unknown viewers and editors without filtering a recipient', async () => {
    const activity = [{
      caseId: 'case-1',
      viewers: [
        { id: 'user-1', forename: 'Alice', surname: 'Viewer' },
        { id: 'user-2', forename: 'Bob', surname: 'Viewer' }
      ],
      unknownViewers: 1,
      editors: [
        { id: 'user-3', forename: 'Carol', surname: 'Editor' },
        { id: 'user-4', forename: 'Dan', surname: 'Editor' }
      ],
      unknownEditors: 2
    }];
    const originalGetActivityForCases = activityService.getActivityForCases;
    activityService.getActivityForCases = async () => activity;
    const handlers = createHandlers(activityService, serviceClient);

    try {
      await handlers.notify('case-1');

      expect(calls[0]).to.deep.equal([
        'sendToAll',
        { event: 'activity', data: activity },
        {}
      ]);
    } finally {
      activityService.getActivityForCases = originalGetActivityForCases;
    }
  });

  it('joins and broadcasts the complete mixed activity list for three connections', async () => {
    const users = [
      { uid: 'user-a', forename: 'Alice', surname: 'User' },
      { uid: 'user-b', forename: 'Bob', surname: 'User' },
      { uid: 'user-c', forename: 'Carol', surname: 'User' }
    ];
    const activities = [];
    const multiUserService = {
      ...activityService,
      redis: { set: async () => 'OK' },
      addActivity: async (caseId, user, connectionId, activity) => {
        activities.push({
          caseId, user, connectionId, activity
        });
      },
      getActivityForCases: async ([caseId]) => [{
        caseId,
        viewers: activities
          .filter((entry) => entry.activity === 'view')
          .map((entry) => ({
            id: entry.user.uid,
            forename: entry.user.forename,
            surname: entry.user.surname
          })),
        unknownViewers: 0,
        editors: activities
          .filter((entry) => entry.activity === 'edit')
          .map((entry) => ({
            id: entry.user.uid,
            forename: entry.user.forename,
            surname: entry.user.surname
          })),
        unknownEditors: 0
      }]
    };
    const handlers = createHandlers(multiUserService, serviceClient);
    const connections = users.map((user, index) => ({
      user,
      ...trackedConnection([], `connection-${index + 1}`)
    }));

    await Promise.all(connections.map(({ connection, user }, index) => (
      handlers.addActivity(connection, 'case-1', user, index === 1 ? 'edit' : 'view')
    )));
    await handlers.notify('case-1');

    connections.forEach(({ connectionCalls }, index) => {
      expect(connectionCalls).to.deep.equal([
        ['addConnection', keys.case.base('case-1'), `connection-${index + 1}`]
      ]);
    });
    expect(calls).to.deep.equal([[
      'sendToAll',
      {
        event: 'activity',
        data: [{
          caseId: 'case-1',
          viewers: [
            { id: 'user-a', forename: 'Alice', surname: 'User' },
            { id: 'user-c', forename: 'Carol', surname: 'User' }
          ],
          unknownViewers: 0,
          editors: [{ id: 'user-b', forename: 'Bob', surname: 'User' }],
          unknownEditors: 0
        }]
      },
      {}
    ]]);
  });

  it('does not send a duplicate notification claimed by another replica', async () => {
    activityService.redis.set = async () => null;
    const handlers = createHandlers(activityService, serviceClient);

    await handlers.notify('case-1', { notificationId: 'notification-1' });

    expect(calls).to.deep.equal([]);
    activityService.redis.set = async (...args) => {
      calls.push(['set', ...args]);
      return 'OK';
    };
  });

  it('coalesces consecutive case changes and broadcasts only the latest activity', async () => {
    const handlers = createHandlers(activityService, serviceClient);

    const firstNotification = handlers.notify('case-1', { notificationId: 'notification-1' });
    await new Promise((resolve) => setTimeout(resolve, 150));
    const latestNotification = handlers.notify('case-1', { notificationId: 'notification-2' });
    await Promise.all([firstNotification, latestNotification]);

    expect(calls).to.deep.equal([
      [
        'set',
        'web-pubsub:notification:case-1:notification-2',
        calls[0][2],
        'PX',
        5000,
        'NX'
      ],
      [
        'sendToAll',
        { event: 'activity', data: [{ caseId: 'case-1', viewers: [], editors: [] }] },
        {}
      ]
    ]);
  });

  it('emits watched case activity to the requesting connection', async () => {
    const connectionCalls = [];
    const connection = {
      id: 'connection-1',
      leaveCaseGroups: async () => connectionCalls.push(['leaveCaseGroups']),
      join: async (...args) => connectionCalls.push(['join', ...args]),
      emit: async (...args) => connectionCalls.push(['emit', ...args])
    };
    const handlers = createHandlers(activityService, serviceClient);

    const result = await handlers.watch(connection, ['case-1']);

    expect(result).to.equal(undefined);
    expect(connectionCalls).to.deep.equal([
      ['leaveCaseGroups'],
      ['join', 'c:case-1'],
      ['emit', 'activity', [{ caseId: 'case-1', viewers: [], editors: [] }]]
    ]);
    expect(calls).to.deep.equal([
      ['removeConnectionActivity', 'connection-1', true]
    ]);
  });

  it('broadcasts removal when an active user navigates back to search', async () => {
    const { connection, connectionCalls } = trackedConnection([
      keys.case.base('case-1')
    ]);
    const originalRemove = activityService.removeConnectionActivity;
    activityService.removeConnectionActivity = async () => ({
      caseId: 'case-1',
      options: {
        notificationId: 'watch-removal-1',
        excludedConnectionId: 'connection-1'
      }
    });
    const handlers = createHandlers(activityService, serviceClient);

    try {
      await handlers.watch(connection, ['search-case-1']);

      expect(calls).to.deep.include([
        'sendToAll',
        { event: 'activity', data: [{ caseId: 'case-1', viewers: [], editors: [] }] },
        {}
      ]);
      expect(connectionCalls).to.deep.include(
        ['removeConnection', keys.case.base('case-1'), 'connection-1']
      );
    } finally {
      activityService.removeConnectionActivity = originalRemove;
    }
  });

  it('replaces watched cases when view or edit activity starts', async () => {
    const { connection, connectionCalls } = trackedConnection([
      keys.case.base('old-case-1'),
      keys.case.base('old-case-2')
    ]);
    const handlers = createHandlers(activityService, serviceClient);
    const user = { uid: 'user-1', forename: 'Alice', surname: 'User' };

    await handlers.addActivity(connection, 'case-1', user, 'view');

    expect([...connection.rooms]).to.deep.equal([keys.case.base('case-1')]);
    expect(connectionCalls).to.deep.equal([
      ['removeConnection', keys.case.base('old-case-1'), 'connection-1'],
      ['removeConnection', keys.case.base('old-case-2'), 'connection-1'],
      ['addConnection', keys.case.base('case-1'), 'connection-1']
    ]);
    expect(calls).to.deep.equal([
      ['addActivity', 'case-1', user, 'connection-1', 'view']
    ]);
  });

  it('broadcasts a view or edit change directly to the Azure case group', async () => {
    const { connection } = trackedConnection([], 'connection-a');
    const user = { uid: 'user-a', forename: 'Alice', surname: 'User' };
    const originalAddActivity = activityService.addActivity;
    activityService.addActivity = async () => [{
      caseId: 'case-1',
      options: { notificationId: 'view-edit-change-1' }
    }];
    const handlers = createHandlers(activityService, serviceClient);

    try {
      await handlers.addActivity(connection, 'case-1', user, 'edit');

      expect(calls[0][0]).to.equal('set');
      expect(calls[0][1]).to.equal(
        'web-pubsub:notification:case-1:view-edit-change-1'
      );
      expect(calls[1]).to.deep.equal([
        'sendToAll',
        { event: 'activity', data: [{ caseId: 'case-1', viewers: [], editors: [] }] },
        {}
      ]);
    } finally {
      activityService.addActivity = originalAddActivity;
    }
  });

  it('does not fail the originating activity when the broadcast fails', async () => {
    const failingServiceClient = {
      group: () => ({
        sendToAll: async () => {
          throw new Error('Web PubSub unavailable');
        }
      })
    };
    const { connection } = trackedConnection([], 'connection-a');
    const user = { uid: 'user-a', forename: 'Alice', surname: 'User' };
    const service = {
      ...activityService,
      addActivity: async () => [{
        caseId: 'case-1',
        options: { notificationId: 'failed-broadcast-1' }
      }]
    };
    const handlers = createHandlers(service, failingServiceClient);

    await handlers.addActivity(connection, 'case-1', user, 'view');

    expect(calls[0][0]).to.equal('set');
  });

  it('stops watching only the requested case', async () => {
    const { connection, connectionCalls } = trackedConnection([
      keys.case.base('case-1'),
      keys.case.base('case-2')
    ]);
    const handlers = createHandlers(activityService, serviceClient);

    await handlers.stop(connection, 'case-1');

    expect([...connection.rooms]).to.deep.equal([keys.case.base('case-2')]);
    expect(connectionCalls).to.deep.equal([
      ['sendToConnection', 'connection-1', {
        event: 'activity', data: [{ caseId: 'case-1', viewers: [], editors: [] }]
      }],
      ['removeConnection', keys.case.base('case-1'), 'connection-1']
    ]);
    expect(calls).to.deep.equal([
      ['removeConnectionActivity', 'connection-1']
    ]);
  });

  it('sends the stopping connection one direct snapshot and excludes it from the group broadcast', async () => {
    const { connection, connectionCalls } = trackedConnection([
      keys.case.base('case-1')
    ]);
    const originalRemove = activityService.removeConnectionActivity;
    activityService.removeConnectionActivity = async () => ({
      caseId: 'case-1',
      options: {
        notificationId: 'stop-notification-1',
        excludedConnectionId: 'connection-1'
      }
    });
    const handlers = createHandlers(activityService, serviceClient);

    try {
      await handlers.stop(connection, 'case-1');

      expect(calls.at(-1)).to.deep.equal([
        'sendToAll',
        { event: 'activity', data: [{ caseId: 'case-1', viewers: [], editors: [] }] },
        { excludedConnections: ['connection-1'] }
      ]);
      expect(connectionCalls).to.deep.equal([
        ['sendToConnection', 'connection-1', {
          event: 'activity', data: [{ caseId: 'case-1', viewers: [], editors: [] }]
        }],
        ['removeConnection', keys.case.base('case-1'), 'connection-1']
      ]);
    } finally {
      activityService.removeConnectionActivity = originalRemove;
    }
  });

  it('stops watching all supplied cases while retaining other subscriptions', async () => {
    const { connection, connectionCalls } = trackedConnection([
      keys.case.base('case-1'),
      keys.case.base('case-2'),
      keys.case.base('case-3')
    ]);
    const handlers = createHandlers(activityService, serviceClient);

    await handlers.stopAll(connection, ['case-1', 'case-2']);

    expect([...connection.rooms]).to.deep.equal([keys.case.base('case-3')]);
    expect(connectionCalls).to.deep.equal([
      ['sendToConnection', 'connection-1', {
        event: 'activity', data: [{ caseId: 'case-1', viewers: [], editors: [] }]
      }],
      ['removeConnection', keys.case.base('case-1'), 'connection-1'],
      ['removeConnection', keys.case.base('case-2'), 'connection-1']
    ]);
    expect(calls).to.deep.equal([
      ['removeUserActivity', 'connection-1']
    ]);
  });

  it('stops every case subscription when stopAll has no caseIds', async () => {
    const { connection, connectionCalls } = trackedConnection([
      keys.case.base('case-1'),
      keys.case.base('case-2')
    ]);
    const handlers = createHandlers(activityService, serviceClient);

    await handlers.stopAll(connection, []);

    expect([...connection.rooms]).to.deep.equal([]);
    expect(connectionCalls).to.deep.equal([
      ['sendToConnection', 'connection-1', {
        event: 'activity', data: [{ caseId: 'case-1', viewers: [], editors: [] }]
      }],
      ['removeConnection', keys.case.base('case-1'), 'connection-1'],
      ['removeConnection', keys.case.base('case-2'), 'connection-1']
    ]);
    expect(calls).to.deep.equal([
      ['removeUserActivity', 'connection-1']
    ]);
  });

  [
    ['stop', 'case-1'],
    ['stopAll', ['case-1']],
    ['stopAll', []]
  ].forEach(([method, caseIds]) => {
    it(`${method} sends a direct snapshot before leaving and acknowledging while another pod broadcasts (${JSON.stringify(caseIds)})`, async () => {
      const activity = [{ caseId: 'case-1', viewers: [], editors: [] }];
      const change = {
        caseId: 'case-1',
        options: { notificationId: 'shared-notification', excludedConnectionId: 'connection-1' }
      };
      const events = [];
      const received = { 'connection-1': [], 'connection-2': [] };
      let claimed = false;
      let finishBroadcast;
      let broadcastStarted;
      const started = new Promise((resolve) => { broadcastStarted = resolve; });
      const broadcast = new Promise((resolve) => { finishBroadcast = resolve; });
      let finishDirectSend;
      let directStarted;
      const sending = new Promise((resolve) => { directStarted = resolve; });
      const direct = new Promise((resolve) => { finishDirectSend = resolve; });
      const sharedService = {
        ...activityService,
        redis: {
          set: async () => {
            if (claimed) { return null; }
            claimed = true;
            return 'OK';
          }
        },
        getActivityForCases: async () => activity,
        removeConnectionActivity: async (...args) => {
          expect(args).to.deep.equal(['connection-1']);
          return change;
        },
        removeUserActivity: async (...args) => {
          expect(args).to.deep.equal(['connection-1']);
          return change;
        }
      };
      const client = {
        group: () => ({
          sendToAll: async (message, options) => {
            expect(options).to.deep.equal({ excludedConnections: ['connection-1'] });
            broadcastStarted();
            await broadcast;
            Object.keys(received).filter((id) => !options.excludedConnections.includes(id))
              .forEach((id) => received[id].push(message));
            events.push('broadcast-complete');
          }
        })
      };
      const otherPod = createHandlers(sharedService, client);
      const stoppingPod = createHandlers(sharedService, client);
      const stoppingClient = {
        ...client,
        group: () => ({ removeConnection: async () => events.push('leave') }),
        sendToConnection: async (connectionId, message) => {
          expect(connectionId).to.equal('connection-1');
          expect(message).to.deep.equal({ event: 'activity', data: activity });
          directStarted();
          await direct;
          received[connectionId].push(message);
          events.push('direct-complete');
        }
      };
      const router = createRouter(stoppingClient, stoppingPod);

      const notification = otherPod.notify('case-1', change.options);
      await started;
      const stop = router.handleUserEvent({
        context: {
          connectionId: 'connection-1',
          eventName: method,
          states: { user: { uid: 'user-1' }, rooms: ['c:case-1'] }
        },
        data: method === 'stop' ? { caseId: caseIds } : { caseIds }
      }, {
        setState: () => {},
        success: () => events.push('ack'),
        fail: () => events.push('failed-ack')
      });
      try {
        await sending;
        expect(events).to.deep.equal([]);
        finishDirectSend();
        await stop;
        expect(events).to.deep.equal(['direct-complete', 'leave', 'ack']);
      } finally {
        finishDirectSend();
        finishBroadcast();
        await Promise.all([notification, stop]);
      }
      expect(received['connection-1']).to.deep.equal([{ event: 'activity', data: activity }]);
      expect(received['connection-2']).to.deep.equal([{ event: 'activity', data: activity }]);
    });
  });

  it('retains the subscription if the direct stop snapshot fails and sends it on retry', async () => {
    const events = [];
    let failSend = true;
    let removed = false;
    const connection = {
      id: 'connection-1',
      emit: async () => {
        if (failSend) { throw new Error('Direct send failed'); }
        events.push('activity');
      },
      leave: async () => events.push('leave')
    };
    const handlers = createHandlers({
      ...activityService,
      // A retry may have no removal change because the first request removed it.
      removeConnectionActivity: async () => {
        if (removed) { return null; }
        removed = true;
        return { caseId: 'case-1', options: { notificationId: 'retry-stop' } };
      }
    }, serviceClient);
    let failure;
    try {
      await handlers.stop(connection, 'case-1');
    } catch (error) {
      failure = error;
    }
    expect(failure.message).to.equal('Direct send failed');
    expect(events).to.deep.equal([]);
    failSend = false;
    await handlers.stop(connection, 'case-1');
    expect(events).to.deep.equal(['activity', 'leave']);
  });

  it('delivers the direct stop snapshot even when the group broadcast fails', async () => {
    const { connection, connectionCalls } = trackedConnection(['c:case-1']);
    const handlers = createHandlers({
      ...activityService,
      removeConnectionActivity: async () => ({
        caseId: 'case-1', options: { notificationId: 'failed-stop-broadcast' }
      })
    }, {
      group: () => ({ sendToAll: async () => { throw new Error('Broadcast failed'); } })
    });
    await handlers.stop(connection, 'case-1');
    expect(connectionCalls.map(([operation]) => operation)).to.deep.equal([
      'sendToConnection', 'removeConnection'
    ]);
  });
});
