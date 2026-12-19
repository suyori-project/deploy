import crypto from "node:crypto";

export function createUsers() {
  return {
    alice: {
      id: 1001,
      name: "alice_al",
      token: crypto.randomUUID(),
      entries: new Map([
        [
          154587,
          {
            id: 5001,
            mediaId: 154587,
            status: "CURRENT",
            progress: 0,
            repeat: 0,
            score: 90,
            notes: "Alice initial watch",
            private: false,
            updatedAt: Math.floor(Date.now() / 1000) - 120,
            startedAt: { year: 2025, month: 1, day: 2 },
            completedAt: { year: null, month: null, day: null },
            customLists: {},
          },
        ],
        [
          166240,
          {
            id: 5002,
            mediaId: 166240,
            status: "PLANNING",
            progress: 0,
            repeat: 0,
            score: 0,
            notes: "To delete remotely in E2E",
            private: false,
            updatedAt: Math.floor(Date.now() / 1000) - 60,
            startedAt: { year: null, month: null, day: null },
            completedAt: { year: null, month: null, day: null },
            customLists: {},
          },
        ],
      ]),
    },
    bob: {
      id: 1002,
      name: "bob_al",
      token: crypto.randomUUID(),
      entries: new Map([
        [
          113415,
          {
            id: 5003,
            mediaId: 113415,
            status: "CURRENT",
            progress: 3,
            repeat: 0,
            score: 85,
            notes: "Bob isolated list",
            private: false,
            updatedAt: Math.floor(Date.now() / 1000) - 60,
            startedAt: { year: 2025, month: 2, day: 1 },
            completedAt: { year: null, month: null, day: null },
            customLists: {},
          },
        ],
      ]),
    },
  };
}
