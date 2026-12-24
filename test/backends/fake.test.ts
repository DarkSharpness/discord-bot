import { FakeBackend, FakeMachine } from '../../src/backends/fake/fake.ts';
import { contract, type Harness } from './contract.ts';

const open = async (): Promise<Harness> => {
  const machine = new FakeMachine();
  const running = (id: string) => machine.processes.get(id)!;
  return {
    backend: new FakeBackend(machine),
    say: { reply: (word) => `reply ${word}`, also: (word) => `reply ${word}`, work: (ms, word) => `sleep ${ms} ${word}`, ask: () => 'ask' },
    crash: async (agent) => running(agent.record.run!.id).kill(null),
    type: async (agent, text) => running(agent.record.run!.id).type(text),
    close: async () => {},
  };
};

contract('fake', open);
