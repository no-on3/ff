import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import configuration from '../config/configuration';
import { podWatchRestarts } from '../monitoring/operator-metrics';
import { KubernetesOrchestrator } from './kubernetes/kubernetes.orchestrator';
import { PodView } from './kubernetes/pod-view';
import { OrchestratorModule } from './orchestrator.module';
import { ORCHESTRATOR } from './orchestrator.types';

function compileWithDriver(driver: string) {
  const defaults = configuration({ FF_AUTH_MODE: 'dev', FF_DEV_ACCOUNT_ID: '000000000001' });
  return Test.createTestingModule({
    imports: [
      ConfigModule.forRoot({
        isGlobal: true,
        ignoreEnvFile: true,
        load: [
          () => ({
            orchestrator: { driver },
            // An http:// URL needs no CA file, and the token is read lazily: nothing touches a cluster.
            kubernetes: { ...defaults.kubernetes, apiUrl: 'http://127.0.0.1:1' },
          }),
        ],
      }),
      OrchestratorModule,
    ],
  }).compile();
}

describe('OrchestratorModule', () => {
  it('provides the Kubernetes driver', async () => {
    const moduleRef = await compileWithDriver('kubernetes');

    expect(moduleRef.get(ORCHESTRATOR)).toBeInstanceOf(KubernetesOrchestrator);
  });

  it("starts the view of the functions' pods with the backend, counts its watch's failures, and stops it as the backend closes", async () => {
    const moduleRef = await compileWithDriver('kubernetes');
    const view = moduleRef.get(PodView);
    const failures = async () => (await podWatchRestarts.get()).values.find((value) => value.labels.reason === 'failure')?.value ?? 0;
    const before = await failures();

    await moduleRef.init();
    // No cluster answers at 127.0.0.1:1: the watch's list fails, is counted, and is tried again after a pause.
    for (const deadline = Date.now() + 2_000; (await failures()) === before; ) {
      if (Date.now() > deadline) throw new Error('the watch never tried');
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await moduleRef.close();
    const stopped = await failures();
    await new Promise((resolve) => setTimeout(resolve, 500));

    expect(view.current).toBe(false);
    expect(await failures()).toBe(stopped);
  });

  it.each(['nomad', 'bogus'])('fails fast at boot on an unsupported driver (%s)', async (driver) => {
    await expect(compileWithDriver(driver)).rejects.toThrow(`Unsupported ORCHESTRATOR driver "${driver}"`);
  });
});
