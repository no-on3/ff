import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { observeColdStartStages, podWatchObserver, startCpuObserver } from '../monitoring/operator-metrics';
import { KubeApi, KubeClient } from './kubernetes/kube-client';
import { KubernetesOrchestrator } from './kubernetes/kubernetes.orchestrator';
import { KubernetesSettings, resolveKubernetesSettings } from './kubernetes/kubernetes.settings';
import { PodView } from './kubernetes/pod-view';
import { StartCpu } from './kubernetes/start-cpu';
import { ORCHESTRATOR, Orchestrator } from './orchestrator.types';

export const SUPPORTED_DRIVERS = ['kubernetes'] as const;

const KUBERNETES_SETTINGS = Symbol('KUBERNETES_SETTINGS');
const KUBE_API = Symbol('KUBE_API');

/**
 * Provides the ORCHESTRATOR token. Kubernetes is the only driver
 * (docs/adr/0001-orchestrator-kubernetes.md); the token and the Orchestrator
 * interface keep callers independent of it. Unknown drivers fail at boot.
 * One client of the cluster's API serves the driver and the view of the
 * functions' pods, whose watch runs from the backend's start to its close;
 * the view tells the end of the CPU a pod starts with of each pod.
 */
@Module({
  imports: [ConfigModule],
  providers: [
    {
      provide: KUBERNETES_SETTINGS,
      inject: [ConfigService],
      useFactory: (config: ConfigService): KubernetesSettings => {
        const driver = config.get<string>('orchestrator.driver');
        if (driver !== 'kubernetes') {
          throw new Error(
            `Unsupported ORCHESTRATOR driver "${driver}". Supported: ${SUPPORTED_DRIVERS.join(', ')}`,
          );
        }
        return resolveKubernetesSettings(config);
      },
    },
    {
      provide: KUBE_API,
      inject: [KUBERNETES_SETTINGS],
      useFactory: (settings: KubernetesSettings): KubeApi =>
        new KubeClient({ server: settings.apiUrl, tokenFile: settings.tokenFile, caFile: settings.caFile }),
    },
    {
      provide: PodView,
      inject: [KUBERNETES_SETTINGS, KUBE_API],
      useFactory: (settings: KubernetesSettings, api: KubeApi) => new PodView(api, settings.namespacePrefix, podWatchObserver),
    },
    {
      // Pods made with more CPU than their size's, while the setting was on, are lowered even once it is off.
      provide: StartCpu,
      inject: [KUBERNETES_SETTINGS, KUBE_API, PodView],
      useFactory: (settings: KubernetesSettings, api: KubeApi, view: PodView) => new StartCpu(api, view, settings.startCpu.seconds, startCpuObserver),
    },
    {
      provide: ORCHESTRATOR,
      inject: [KUBERNETES_SETTINGS, KUBE_API, PodView],
      // Its waits end as the view sees the pods get there, and fall back to reading the Deployment while it can't.
      useFactory: (settings: KubernetesSettings, api: KubeApi, view: PodView): Orchestrator =>
        new KubernetesOrchestrator(settings, api, { view, coldStartStages: observeColdStartStages }),
    },
  ],
  exports: [ORCHESTRATOR],
})
export class OrchestratorModule {}
