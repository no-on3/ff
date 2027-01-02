import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { MinuteCounts } from '../common/minute-counts';
import { CountedRequest } from './counted-request';
import { StorageRequestCount } from './storage-request-count.entity';

/**
 * Buckets' requests, counted by the front door (ADR 0009, §7): a row for each
 * bucket, class and minute (MinuteCounts), each in the minute it began in,
 * unless that one is written already, as for a long upload.
 */
@Injectable()
export class StorageRequestCountsService extends MinuteCounts<StorageRequestCount> {
  constructor(@InjectRepository(StorageRequestCount) counts: Repository<StorageRequestCount>) {
    super(counts, StorageRequestCount, { what: "buckets' requests", key: ['bucketId', 'class'] });
  }

  count({ bucketId, accountId, bucketName, class: requestClass, method, status, bytesIn, bytesOut, at }: CountedRequest): void {
    this.add(
      {
        bucketId,
        class: requestClass,
        accountId,
        name: bucketName,
        requests: 1,
        gets: method === 'GET' ? 1 : 0,
        puts: method === 'PUT' ? 1 : 0,
        errors4xx: status >= 400 && status < 500 ? 1 : 0,
        errors5xx: status >= 500 ? 1 : 0,
        bytesIn: BigInt(bytesIn),
        bytesOut: BigInt(bytesOut),
      },
      at,
    );
  }
}
