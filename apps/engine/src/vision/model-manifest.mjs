import { homedir } from 'node:os';
import { join } from 'node:path';

export const MOVENET_MODEL = Object.freeze({
  id: 'movenet-multipose-lightning-v1',
  name: 'MoveNet MultiPose Lightning',
  version: '1',
  source: 'https://www.kaggle.com/models/google/movenet',
  downloadUrl: 'https://www.kaggle.com/api/v1/models/google/movenet/tfjs/multipose-lightning/1/download',
  archiveSha256: '988a0e71502c9cbfb7d65b9502a80f75a27f683fa36fb0f727ec65dcd01ad490',
  archiveBytes: 8_819_280,
  license: 'Apache-2.0',
  licenseUrl: 'https://github.com/tensorflow/tfhub.dev/blob/master/assets/docs/google/models/movenet/multipose/lightning/tfjs/1.md',
  maxPeople: 6,
  landmarkCount: 17,
  maxDimension: 256,
  files: Object.freeze({
    'model.json': Object.freeze({ bytes: 249_070, sha256: '7d1875fc5508a0e094de7f4c6a9ab8037680fde8f1c8780da9b09d966983ae7a' }),
    'group1-shard1of3.bin': Object.freeze({ bytes: 4_194_304, sha256: '67b47c89fdec3307e0523e7e9854ea762e7e8f332c71e7a255d94eff96b37f7c' }),
    'group1-shard2of3.bin': Object.freeze({ bytes: 4_194_304, sha256: '44e8bcd60443be39f69c53242324bdf1ef7e19a934816097e00f05792c71baa5' }),
    'group1-shard3of3.bin': Object.freeze({ bytes: 1_060_230, sha256: 'bebbeadc125f787f07948865c88d1a998d9f3fc1f67e1ecaa7e76f8e5fdf8bf0' }),
  }),
});

export function getModelDirectory() {
  const root = process.env.DUMB_ENGINE_MODELS_DIR || join(homedir(), '.dumb', 'models');
  return join(root, MOVENET_MODEL.id);
}

export const VISION_TEST_FIXTURE = Object.freeze({
  url: 'https://cdn.pixabay.com/video/2022/12/07/142030-779071797_large.mp4',
  sourcePage: 'https://pixabay.com/videos/dance-group-music-fitness-party-142030/',
  author: 'Matthias_Groeneveld',
  license: 'Pixabay Content License',
  licenseUrl: 'https://pixabay.com/service/license-summary/',
  sha256: 'b5ee625e65c77c2cdf14a875f821f412a7248aac6037a0077d543eb15daabe33',
  bytes: 43_252_983,
  fileName: 'pixabay-dance-142030.mp4',
  width: 3840,
  height: 2160,
  duration: 14.933333,
});
