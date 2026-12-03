const keys = require('../../../../../app/web-pubsub/redis/keys');
const utils = require('../../../../../app/web-pubsub/utils');
const ActivityService = require('../../../../../app/web-pubsub/service/activity-service');
const expect = require('chai').expect;
const sandbox = require("sinon").createSandbox();

describe('web-pubsub.service.activity-service', () => {
  // An instance that can be tested.
  let activityService;

  // Helper functions to reduce duplication
  const expectNoPipelineCalls = () => {
    expect(MOCK_REDIS.pipelines).to.have.lengthOf(0);
  };

  const expectPipelineContains = (pipe, ...expectedValues) => {
    const assertions = expect(pipe).to.be.an('array').with.a.lengthOf(expectedValues.length);
    expectedValues.forEach(val => assertions.and.to.contain(val));
    return assertions;
  };

  const expectNotificationSent = (caseId, approximateTime = Date.now(), tolerance = 20) => {
    const message = MOCK_REDIS.messages.find(m => m.channel === keys.case.base(caseId));
    expect(message).to.exist;
    let messageTS = Number.parseInt(message.message, 10);
    if (Number.isNaN(messageTS)) {
      messageTS = JSON.parse(message.message).timestamp;
    }
    expect(messageTS).to.be.approximately(approximateTime, tolerance);
  };

  const expectNotificationExcludesConnection = (caseId, connectionId) => {
    const message = MOCK_REDIS.messages.find(m => m.channel === keys.case.base(caseId));
    expect(message).to.exist;
    expect(JSON.parse(message.message).excludedConnectionId).to.equal(connectionId);
  };

  const USER_ID = 'a';
  const CASE_ID = '1234567890';
  const TTL_USER = 20;
  const TTL_ACTIVITY = 99;
  const MOCK_CONFIG = {
    getCalls: [],
    keys: {
      'redis.webPubSub.activityTtlSec': TTL_ACTIVITY,
      'redis.webPubSub.userDetailsTtlSec': TTL_USER
    },
    get: (key) => {
      MOCK_CONFIG.getCalls.push(key);
      return MOCK_CONFIG.keys[key];
    }
  };
  const MOCK_REDIS = {
    messages: [],
    gets: [],
    pipelines: [],
    pipelineFailureLogs: [],
    pipelineMode: undefined,
    publish: (channel, message) => {
      MOCK_REDIS.messages.push({ channel, message });
    },
    get: (key) => {
      MOCK_REDIS.gets.push(key);
      return JSON.stringify({
        activityKey: keys.case.view(CASE_ID),
        caseId: CASE_ID,
        userId: USER_ID
      });
    },
    pipeline: (pipes) => {
      MOCK_REDIS.pipelines.push(pipes);
      let execResult = null;
      switch (MOCK_REDIS.pipelineMode) {
        case 'get':
          if (MOCK_REDIS.isUserGet(pipes)) {
            execResult = MOCK_REDIS.userPipeline(pipes);
          } else {
            execResult = MOCK_REDIS.casePipeline(pipes);
          }
          break;
        case 'connection':
          execResult = CASE_ID;
          break;
        case 'user':
          execResult = MOCK_REDIS.userPipeline(pipes);
          break;
      }
      return {
        exec: () => {
          return execResult;
        }
      };
    },
    multi: (commands) => MOCK_REDIS.pipeline(commands),
    casePipeline: (pipes) => {
      return pipes.map(() => {
        return [null, [
          utils.toActivityMember(USER_ID, 'connection-1'),
          utils.toActivityMember('MISSING', 'connection-2')
        ]];
      });
    },
    userPipeline: (pipes) => {
      return pipes.map((pipe) => {
        const id = pipe[1].replace(`${keys.prefixes.user}:`, '');
        if (id === 'MISSING') {
          return [null, null];
        }
        return [null, JSON.stringify({ id, forename: `Bob ${id.toUpperCase()}`, surname: 'Smith' })];
      });
    },
    logPipelineFailures: (result, message) => {
      MOCK_REDIS.pipelineFailureLogs.push({ result, message });
    },
    isUserGet: (pipes) => {
      if (pipes.length > 0) {
        return pipes[0][0] === 'get';
      }
      return false;
    }
  };

  beforeEach(() => {
    activityService = ActivityService(MOCK_CONFIG, MOCK_REDIS);
  });

  afterEach(async () => {
    MOCK_CONFIG.getCalls.length = 0;
    MOCK_REDIS.messages.length = 0;
    MOCK_REDIS.gets.length = 0;
    MOCK_REDIS.pipelines.length = 0;
    MOCK_REDIS.pipelineMode = undefined;
    MOCK_REDIS.pipelineFailureLogs.length = 0;
  });

  it('should have appropriately initialised from the config', () => {
    expect(MOCK_CONFIG.getCalls).to.include('redis.webPubSub.activityTtlSec');
    expect(activityService.ttl.activity).to.equal(TTL_ACTIVITY);
    expect(MOCK_CONFIG.getCalls).to.include('redis.webPubSub.userDetailsTtlSec');
    expect(activityService.ttl.user).to.equal(TTL_USER);
  });

  describe('notifyChange', () => {
    it('should broadcast via redis that there is a change to a case', () => {
      const NOW = Date.now();
      activityService.notifyChange(CASE_ID);
      expect(MOCK_REDIS.messages).to.have.lengthOf(1);
      expectNotificationSent(CASE_ID, NOW);
    });
    it('should handle a null caseId', () => {
      activityService.notifyChange(null);
      expect(MOCK_REDIS.messages).to.have.lengthOf(0);
    });
  });

  describe('getConnectionActivity', () => {
    it('should appropriately get connection activity', async () => {
      const SOCKET_ID = 'abcdef123456';
      const activity = await activityService.getConnectionActivity(SOCKET_ID);
      expect(MOCK_REDIS.gets).to.have.lengthOf(1);
      expect(MOCK_REDIS.gets[0]).to.equal(keys.connection(SOCKET_ID));
      expect(activity).to.be.an('object');
      expect(activity.activityKey).to.equal(keys.case.view(CASE_ID));
    });
    it('should handle a null caseId', async () => {
      const activity = await activityService.getConnectionActivity(null);
      expect(MOCK_REDIS.messages).to.have.lengthOf(0);
      expect(activity).to.be.null;
    });
  });

  describe('getUserDetails', () => {
    beforeEach(() => {
      MOCK_REDIS.pipelineMode = 'user';
    });

    const verifyUserPipeline = (pipes, userIds) => {
      expect(pipes).to.be.an('array').and.have.lengthOf(userIds.length);
      userIds.forEach((id, index) => {
        expectPipelineContains(pipes[index], 'get', keys.user(id));
      });
    };

    const verifyUserDetails = (userDetails, expectedIds) => {
      expectedIds.forEach((id) => {
        const user = userDetails[id];
        expect(user).to.be.an('object');
        expect(user.forename).to.be.a('string');
        expect(user.surname).to.be.a('string');
      });
    };

    it('should appropriately get user details', async () => {
      const USER_IDS = ['a', 'b'];
      const userDetails = await activityService.getUserDetails(USER_IDS);
      expect(MOCK_REDIS.pipelines).to.have.lengthOf(1);
      verifyUserPipeline(MOCK_REDIS.pipelines[0], USER_IDS);
      verifyUserDetails(userDetails, USER_IDS);
    });
    it('should handle null userIds', async () => {
      const userDetails = await activityService.getUserDetails(null);
      expectNoPipelineCalls();
      expect(userDetails).to.deep.equal({});
    });
    it('should handle empty userIds', async () => {
      const userDetails = await activityService.getUserDetails([]);
      expectNoPipelineCalls();
      expect(userDetails).to.deep.equal({});
    });
    it('should handle a missing user', async () => {
      const USER_IDS = ['a', 'b', 'MISSING'];
      const userDetails = await activityService.getUserDetails(USER_IDS);
      expect(MOCK_REDIS.pipelines).to.have.lengthOf(1);
      verifyUserPipeline(MOCK_REDIS.pipelines[0], USER_IDS);
      USER_IDS.forEach((id) => {
        if (id === 'MISSING') {
          expect(userDetails[id]).to.be.undefined;
        } else {
          const user = userDetails[id];
          expect(user).to.be.an('object');
          expect(user.forename).to.be.a('string');
          expect(user.surname).to.be.a('string');
        }
      });
    });
    it('should handle a null userId', async () => {
      const USER_IDS = ['a', 'b', null];
      const userDetails = await activityService.getUserDetails(USER_IDS);
      expect(MOCK_REDIS.pipelines).to.have.lengthOf(1);
      const pipes = MOCK_REDIS.pipelines[0];
      expect(pipes).to.be.an('array').and.have.lengthOf(USER_IDS.length - 1);
      const validIds = USER_IDS.filter(Boolean);
      verifyUserDetails(userDetails, validIds);
      validIds.forEach((id, index) => {
        expectPipelineContains(pipes[index], 'get', keys.user(id));
      });
    });
  });

  describe('removeConnectionActivity', () => {
    beforeEach(() => {
      MOCK_REDIS.pipelineMode = 'connection';
    });

    it('should appropriately remove connection activity', async () => {
      const NOW = Date.now();
      const SOCKET_ID = 'abcdef123456';
      await activityService.removeConnectionActivity(SOCKET_ID);
      expect(MOCK_REDIS.pipelines).to.have.lengthOf(1);
      const pipes = MOCK_REDIS.pipelines[0];
      expect(pipes).to.be.an('array').with.a.lengthOf(2);
      expectPipelineContains(pipes[0], 'zrem', keys.case.view(CASE_ID), USER_ID);
      expectPipelineContains(pipes[1], 'del', keys.connection(SOCKET_ID));
      expect(MOCK_REDIS.messages).to.have.lengthOf(1);
      expectNotificationSent(CASE_ID, NOW);
      expectNotificationExcludesConnection(CASE_ID, SOCKET_ID);
    });

    it('removes both connection-scoped and legacy user activity members', async () => {
      const SOCKET_ID = 'abcdef123456';
      const activityMember = utils.toActivityMember(USER_ID, SOCKET_ID);
      const originalGet = MOCK_REDIS.get;
      MOCK_REDIS.get = (key) => {
        MOCK_REDIS.gets.push(key);
        return JSON.stringify({
          activityKey: keys.case.view(CASE_ID),
          activityMember,
          caseId: CASE_ID,
          userId: USER_ID
        });
      };

      try {
        await activityService.removeConnectionActivity(SOCKET_ID);

        const pipes = MOCK_REDIS.pipelines[0];
        expect(pipes).to.have.lengthOf(3);
        expectPipelineContains(pipes[0], 'zrem', keys.case.view(CASE_ID), activityMember);
        expectPipelineContains(pipes[1], 'zrem', keys.case.view(CASE_ID), USER_ID);
        expectPipelineContains(pipes[2], 'del', keys.connection(SOCKET_ID));
      } finally {
        MOCK_REDIS.get = originalGet;
      }
    });
    it('should handle a null connectionId', async () => {
      await activityService.removeConnectionActivity(null);
      expectNoPipelineCalls();
    });
  });

  it('publishes stopAll removal with the source exclusion for every subscribing pod', async () => {
    MOCK_REDIS.pipelineMode = 'connection';
    const change = await activityService.removeUserActivity('connection-1');

    expect(MOCK_REDIS.messages).to.have.lengthOf(1);
    expectNotificationExcludesConnection(CASE_ID, 'connection-1');
    expect(change.options).to.deep.equal(JSON.parse(MOCK_REDIS.messages[0].message));
  });

  describe('refreshConnectionActivity', () => {
    const DATE_NOW = 55;

    beforeEach(() => {
      sandbox.stub(Date, 'now').returns(DATE_NOW);
    });

    afterEach(() => {
      sandbox.restore();
    });

    it('should renew activity, connection and user leases without publishing a change', async () => {
      const SOCKET_ID = 'abcdef123456';
      const USER = { uid: USER_ID, given_name: 'Joe', family_name: 'Bloggs' };

      await activityService.refreshConnectionActivity(SOCKET_ID, USER);

      expect(MOCK_REDIS.pipelines).to.have.lengthOf(1);
      const pipes = MOCK_REDIS.pipelines[0];
      expectPipelineContains(
        pipes[0],
        'zadd',
        keys.case.view(CASE_ID),
        DATE_NOW + TTL_ACTIVITY * 1000,
        USER_ID
      );
      expectPipelineContains(pipes[1], 'expire', keys.connection(SOCKET_ID), TTL_USER);
      expectPipelineContains(
        pipes[2],
        'set',
        keys.user(USER_ID),
        `{"id":"${USER_ID}","forename":"Joe","surname":"Bloggs"}`,
        'EX',
        TTL_USER
      );
      expect(MOCK_REDIS.messages).to.have.lengthOf(0);
    });
  });

  describe('addActivity', () => {
    const DATE_NOW = 55;

    beforeEach(() => {
      MOCK_REDIS.pipelineMode = 'add';
      sandbox.stub(Date, 'now').returns(DATE_NOW);
    });

    afterEach(() => {
      sandbox.restore();
    });

    it('should appropriately add view activity', async () => {
      const NOW = Date.now();
      const USER = { uid: USER_ID, given_name: 'Joe', family_name: 'Bloggs' };
      const SOCKET_ID = 'abcdef123456';
      const ACTIVITY_MEMBER = utils.toActivityMember(USER_ID, SOCKET_ID);
      await activityService.addActivity(CASE_ID, USER, SOCKET_ID, 'view');
      expect(MOCK_REDIS.pipelines).to.have.lengthOf(1);
      const pipes = MOCK_REDIS.pipelines[0];
      expectPipelineContains(pipes[0], 'zrem', keys.case.view(CASE_ID), USER_ID);
      expectPipelineContains(pipes[1], 'zadd', keys.case.view(CASE_ID), DATE_NOW + TTL_ACTIVITY * 1000, ACTIVITY_MEMBER);
      expectPipelineContains(pipes[2], 'set', keys.connection(SOCKET_ID), `{"activityKey":"${keys.case.view(CASE_ID)}","activityMember":"${ACTIVITY_MEMBER.replace(/"/g, '\\"')}","caseId":"${CASE_ID}","userId":"${USER_ID}"}`, 'EX', TTL_USER);
      expectPipelineContains(pipes[3], 'set', keys.user(USER_ID), `{"id":"${USER_ID}","forename":"Joe","surname":"Bloggs"}`, 'EX', TTL_USER);
      expect(MOCK_REDIS.messages).to.have.lengthOf(1);
      expectNotificationSent(CASE_ID, NOW);
    });
    it('should notifications about both removed and added cases', async () => {
      const USER = { uid: USER_ID, given_name: 'Joe', family_name: 'Bloggs' };
      const SOCKET_ID = 'abcdef123456';
      const NEW_CASE_ID = '0987654321';
      await activityService.addActivity(NEW_CASE_ID, USER, SOCKET_ID, 'view');
      expect(MOCK_REDIS.messages).to.have.lengthOf(2);
      expect(MOCK_REDIS.messages[0].channel).to.equal(keys.case.base(CASE_ID));
      expect(MOCK_REDIS.messages[1].channel).to.equal(keys.case.base(NEW_CASE_ID));
      expectNotificationExcludesConnection(CASE_ID, SOCKET_ID);
    });
    it('should handle a null caseId', async () => {
      const USER = { uid: USER_ID };
      const SOCKET_ID = 'abcdef123456';
      await activityService.addActivity(null, USER, SOCKET_ID, 'view');
      expectNoPipelineCalls();
    });
    it('should handle a null user', async () => {
      const SOCKET_ID = 'abcdef123456';
      await activityService.addActivity(CASE_ID, null, SOCKET_ID, 'view');
      expectNoPipelineCalls();
    });
    it('should handle a null connectionId', async () => {
      const USER = { uid: USER_ID };
      await activityService.addActivity(CASE_ID, USER, null, 'view');
      expectNoPipelineCalls();
    });
    it('should handle a null activity', async () => {
      const USER = { uid: USER_ID };
      const SOCKET_ID = 'abcdef123456';
      await activityService.addActivity(CASE_ID, USER, SOCKET_ID, null);
      expectNoPipelineCalls();
    });
  });

  describe('getActivityForCases', () => {
    const DATE_NOW = 55;

    beforeEach(() => {
      MOCK_REDIS.pipelineMode = 'get';
      sandbox.stub(Date, 'now').returns(DATE_NOW);
    });

    afterEach(() => {
      sandbox.restore();
    });

    const verifyCaseActivity = (caseActivity, caseId) => {
      expect(caseActivity).to.be.an('object');
      expect(caseActivity.caseId).to.equal(caseId);
      expect(caseActivity.viewers).to.be.an('array').with.a.lengthOf(1);
      expect(caseActivity.viewers[0]).to.be.an('object');
      expect(caseActivity.viewers[0].forename).to.equal(`Bob ${USER_ID.toUpperCase()}`);
      expect(caseActivity.unknownViewers).to.equal(1);
      expect(caseActivity.editors).to.be.an('array').with.a.lengthOf(1);
      expect(caseActivity.editors[0]).to.be.an('object');
      expect(caseActivity.unknownEditors).to.equal(1);
      expect(caseActivity.editors[0].forename).to.equal(`Bob ${USER_ID.toUpperCase()}`);
    };

    it('should appropriately get case activity', async () => {
      const CASE_IDS = ['1234567890','0987654321'];
      const result = await activityService.getActivityForCases(CASE_IDS);
      expect(result).to.be.an('array').with.a.lengthOf(CASE_IDS.length);
      CASE_IDS.forEach((id, index) => {
        verifyCaseActivity(result[index], id);
      });
    });

    it('should include three known viewers and three known editors for the same case', async () => {
      const CASE_IDS = ['1234567890'];
      const originalCasePipeline = MOCK_REDIS.casePipeline;
      const originalUserPipeline = MOCK_REDIS.userPipeline;
      const users = {
        'viewer-1': { id: 'viewer-1', forename: 'Alice', surname: 'Viewer' },
        'viewer-2': { id: 'viewer-2', forename: 'Bob', surname: 'Viewer' },
        'viewer-3': { id: 'viewer-3', forename: 'Carol', surname: 'Viewer' },
        'editor-1': { id: 'editor-1', forename: 'Carol', surname: 'Editor' },
        'editor-2': { id: 'editor-2', forename: 'Dan', surname: 'Editor' },
        'editor-3': { id: 'editor-3', forename: 'Eve', surname: 'Editor' }
      };

      MOCK_REDIS.casePipeline = (pipes) => pipes.map((pipe) => {
        const userIds = pipe[1].endsWith(':viewers')
          ? ['viewer-1', 'viewer-2', 'viewer-3'].map((id) => utils.toActivityMember(id, `${id}-connection`))
          : ['editor-1', 'editor-2', 'editor-3'].map((id) => utils.toActivityMember(id, `${id}-connection`));
        return [null, userIds];
      });
      MOCK_REDIS.userPipeline = (pipes) => pipes.map((pipe) => {
        const id = pipe[1].replace(`${keys.prefixes.user}:`, '');
        return [null, JSON.stringify(users[id])];
      });

      try {
        const result = await activityService.getActivityForCases(CASE_IDS);

        expect(result).to.be.an('array').with.a.lengthOf(1);
        expect(result[0].viewers).to.deep.equal([
          users['viewer-1'], users['viewer-2'], users['viewer-3']
        ]);
        expect(result[0].editors).to.deep.equal([
          users['editor-1'], users['editor-2'], users['editor-3']
        ]);
        expect(result[0].unknownViewers).to.equal(0);
        expect(result[0].unknownEditors).to.equal(0);
      } finally {
        MOCK_REDIS.casePipeline = originalCasePipeline;
        MOCK_REDIS.userPipeline = originalUserPipeline;
      }
    });

    it('should deduplicate reconnecting connections without losing either presence member', async () => {
      const CASE_IDS = [CASE_ID];
      const originalCasePipeline = MOCK_REDIS.casePipeline;
      const originalUserPipeline = MOCK_REDIS.userPipeline;
      const user = { id: USER_ID, forename: 'Alice', surname: 'Viewer' };
      MOCK_REDIS.casePipeline = (pipes) => pipes.map((pipe) => [
        null,
        pipe[1].endsWith(':viewers')
          ? [
            utils.toActivityMember(USER_ID, 'old-connection'),
            utils.toActivityMember(USER_ID, 'new-connection')
          ]
          : []
      ]);
      MOCK_REDIS.userPipeline = () => [[null, JSON.stringify(user)]];

      try {
        const result = await activityService.getActivityForCases(CASE_IDS);
        expect(result[0].viewers).to.deep.equal([user]);
        expect(result[0].unknownViewers).to.equal(0);
      } finally {
        MOCK_REDIS.casePipeline = originalCasePipeline;
        MOCK_REDIS.userPipeline = originalUserPipeline;
      }
    });

    it('should ignore legacy plain user members left by older activity records', async () => {
      const originalCasePipeline = MOCK_REDIS.casePipeline;
      MOCK_REDIS.casePipeline = (pipes) => pipes.map(() => [null, [USER_ID]]);

      try {
        const result = await activityService.getActivityForCases([CASE_ID]);

        expect(result[0].viewers).to.deep.equal([]);
        expect(result[0].editors).to.deep.equal([]);
        expect(result[0].unknownViewers).to.equal(0);
        expect(result[0].unknownEditors).to.equal(0);
      } finally {
        MOCK_REDIS.casePipeline = originalCasePipeline;
      }
    });

    it('should count unknown viewers and editors independently', async () => {
      const CASE_IDS = ['1234567890'];
      const originalCasePipeline = MOCK_REDIS.casePipeline;
      const originalUserPipeline = MOCK_REDIS.userPipeline;
      const users = {
        'known-viewer': { id: 'known-viewer', forename: 'Alice', surname: 'Viewer' },
        'known-editor': { id: 'known-editor', forename: 'Bob', surname: 'Editor' }
      };

      MOCK_REDIS.casePipeline = (pipes) => pipes.map((pipe) => {
        const userIds = pipe[1].endsWith(':viewers')
          ? ['known-viewer', 'missing-viewer'].map((id) => utils.toActivityMember(id, `${id}-connection`))
          : ['known-editor', 'missing-editor-1', 'missing-editor-2']
            .map((id) => utils.toActivityMember(id, `${id}-connection`));
        return [null, userIds];
      });
      MOCK_REDIS.userPipeline = (pipes) => pipes.map((pipe) => {
        const id = pipe[1].replace(`${keys.prefixes.user}:`, '');
        return [null, users[id] ? JSON.stringify(users[id]) : null];
      });

      try {
        const result = await activityService.getActivityForCases(CASE_IDS);

        expect(result).to.be.an('array').with.a.lengthOf(1);
        expect(result[0].viewers).to.deep.equal([users['known-viewer']]);
        expect(result[0].editors).to.deep.equal([users['known-editor']]);
        expect(result[0].unknownViewers).to.equal(1);
        expect(result[0].unknownEditors).to.equal(2);
      } finally {
        MOCK_REDIS.casePipeline = originalCasePipeline;
        MOCK_REDIS.userPipeline = originalUserPipeline;
      }
    });

    it('should handle null caseIds', async () => {
      const result = await activityService.getActivityForCases(null);
      expect(result).to.be.an('array').with.a.lengthOf(0);
      expectNoPipelineCalls();
    });
    it('should handle empty caseIds', async () => {
      const result = await activityService.getActivityForCases([]);
      expect(result).to.be.an('array').with.a.lengthOf(0);
      expectNoPipelineCalls();
    });
  });

});
