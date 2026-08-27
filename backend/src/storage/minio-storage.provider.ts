import { Injectable, InternalServerErrorException, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { S3Client, PutObjectCommand, GetObjectCommand, DeleteObjectCommand, HeadBucketCommand, CreateBucketCommand, PutBucketPolicyCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { v4 as uuidv4 } from 'uuid';
import { Readable } from 'stream';
import { StorageProvider } from './storage.provider';

interface S3Target {
  /** Indica si estamos usando Amazon S3 real (AWS) */
  isAws: boolean;
  /** Endpoint custom (MinIO u otro S3 compatible). undefined para AWS */
  endpoint?: string;
  /** URL pública del bucket */
  publicEndpoint: string;
  /** Regional endpoint solo para presign cuando se usa AWS (path): https://{bucket}.s3.{region}.amazonaws.com */
  publicBucketEndpoint: string;
  bucket: string;
  region: string;
}

@Injectable()
export class MinIOStorageProvider implements StorageProvider, OnModuleInit {
  private s3Client: S3Client;
  private presignClient: S3Client;
  private target: S3Target;

  constructor(private configService: ConfigService) {
    this.target = this.resolveTarget();

    const credentials = this.resolveCredentials();
    const region = this.target.region;

    const s3Config: any = {
      region,
    };
    if (credentials) {
      s3Config.credentials = credentials;
    }
    if (this.target.endpoint) {
      s3Config.endpoint = this.target.endpoint;
      s3Config.forcePathStyle = true; // Necessary for MinIO and S3-compatible storages
    }

    this.s3Client = new S3Client(s3Config);

    // El cliente de presign usa el endpoint público para que las URLs firmadas
    // se generen usando un host accesible desde el navegador.
    const presignConfig: any = {
      region,
    };
    if (credentials) {
      presignConfig.credentials = credentials;
    }
    if (this.target.endpoint) {
      presignConfig.endpoint = this.target.publicEndpoint;
      presignConfig.forcePathStyle = true;
    }

    this.presignClient = new S3Client(presignConfig);
  }

  /**
   * Resuelve el destino del almacenamiento:
   * - Si se define S3_ENDPOINT (o MINIO_HOST) → estamos ante un S3 compatible (MinIO).
   * - Si NO se define endpoint → asumimos Amazon S3 real y usamos el SDK con su
   *   credencial por defecto (IAM role, AWS_ACCESS_KEY_ID, etc.).
   */
  private resolveTarget(): S3Target {
    const bucket = this.configService.get<string>('S3_BUCKET') || 'vire-storage';
    const region = this.configService.get<string>('S3_REGION') || 'us-east-1';
    const explicitEndpoint = this.configService.get<string>('S3_ENDPOINT');
    const publicEndpoint = this.configService.get<string>('S3_PUBLIC_ENDPOINT');

    let endpoint = explicitEndpoint;
    if (!endpoint) {
      const minioHost = this.configService.get<string>('MINIO_HOST');
      const minioPort = this.configService.get<string>('MINIO_PORT') || '9000';
      if (minioHost) {
        endpoint = `http://${minioHost}:${minioPort}`;
      } else {
        // Para local dev el fallback es MinIO en localhost:8333 (mapeado por docker-compose)
        endpoint = 'http://localhost:8333';
      }
    }

    const isAws = !endpoint;

    // AWS: {bucket}.s3.{region}.amazonaws.com  (us-east-1 → s3.amazonaws.com)
    const publicBucketEndpoint = isAws
      ? (region === 'us-east-1'
          ? `https://${bucket}.s3.amazonaws.com`
          : `https://${bucket}.s3.${region}.amazonaws.com`)
      : `${publicEndpoint || endpoint}/${bucket}`;

    // Para MinIO el endpoint público se puede sobreescribir con S3_PUBLIC_ENDPOINT.
    // Para AWS usamos el endpoint regional del bucket.
    const resolvedPublicEndpoint = isAws
      ? publicBucketEndpoint
      : (publicEndpoint || (endpoint.includes('minio') ? 'http://localhost:8333' : endpoint));

    return { isAws, endpoint, publicEndpoint: resolvedPublicEndpoint, publicBucketEndpoint, bucket, region };
  }

  private resolveCredentials(): { accessKeyId: string; secretAccessKey: string } | undefined {
    const accessKeyId = this.configService.get<string>('S3_ACCESS_KEY');
    const secretAccessKey = this.configService.get<string>('S3_SECRET_KEY');

    // Para AWS, si no hay credenciales explícitas dejamos que el SDK use
    // la cadena por defecto (IAM role, variables AWS_*, SharedCredentialsFile...).
    if (!accessKeyId && !secretAccessKey) {
      return undefined;
    }

    return {
      accessKeyId: accessKeyId || 'admin',
      secretAccessKey: secretAccessKey || 'admin1234',
    };
  }

  async onModuleInit() {
    // En AWS real el bucket debe existir previamente; no lo creamos automáticamente.
    if (this.target.isAws) {
      console.log(`[Storage] Usando Amazon S3 real (bucket '${this.target.bucket}' en ${this.target.region}). El bucket debe estar creado en AWS.`);
      return;
    }

    try {
      await this.s3Client.send(new HeadBucketCommand({ Bucket: this.target.bucket }));
    } catch (error) {
      if (error.name === 'NotFound' || error.$metadata?.httpStatusCode === 404) {
        console.log(`[Storage] Bucket '${this.target.bucket}' no encontrado. Creándolo automáticamente...`);
        try {
          await this.s3Client.send(new CreateBucketCommand({ Bucket: this.target.bucket }));
          const policy = JSON.stringify({
            Version: '2012-10-17',
            Statement: [
              {
                Sid: 'PublicReadGetObject',
                Effect: 'Allow',
                Principal: '*',
                Action: 's3:GetObject',
                Resource: `arn:aws:s3:::${this.target.bucket}/*`,
              },
            ],
          });
          await this.s3Client.send(new PutBucketPolicyCommand({ Bucket: this.target.bucket, Policy: policy }));
          console.log(`[Storage] Bucket '${this.target.bucket}' creado y configurado como público exitosamente.`);
        } catch (e) {
          console.error(`[Storage] Fallo al crear el bucket o aplicar la política:`, e);
        }
      }
    }
  }

  async uploadFile(file: Express.Multer.File, folder: string = 'general'): Promise<string> {
    const fileExtension = file.originalname.split('.').pop();
    const uniqueFileName = `${folder}/${uuidv4()}.${fileExtension}`;

    try {
      await this.s3Client.send(
        new PutObjectCommand({
          Bucket: this.target.bucket,
          Key: uniqueFileName,
          Body: file.buffer,
          ContentType: file.mimetype,
        })
      );

      return `${this.target.publicEndpoint}/${uniqueFileName}`;
    } catch (error) {
      console.error('Error uploading to storage:', error);
      throw new InternalServerErrorException('Could not upload file to storage');
    }
  }

  async generatePresignedUrl(folder: string, originalName: string, mimeType: string): Promise<{ uploadUrl: string, fileKey: string, publicUrl: string }> {
    const fileExtension = originalName.split('.').pop();
    const uniqueFileName = `${folder}/${uuidv4()}.${fileExtension}`;

    try {
      const command = new PutObjectCommand({
        Bucket: this.target.bucket,
        Key: uniqueFileName,
        ContentType: mimeType,
      });

      // La URL expira en 15 minutos
      const uploadUrl = await getSignedUrl(this.presignClient, command, { expiresIn: 900 });
      const publicUrl = `${this.target.publicEndpoint}/${uniqueFileName}`;

      return { uploadUrl, fileKey: uniqueFileName, publicUrl };
    } catch (error) {
      console.error('Error generating presigned URL:', error);
      throw new InternalServerErrorException('Could not generate upload ticket');
    }
  }

  async getFileStream(fileKey: string): Promise<Readable> {
    try {
      const command = new GetObjectCommand({
        Bucket: this.target.bucket,
        Key: fileKey,
      });
      const response = await this.s3Client.send(command);
      return response.Body as Readable;
    } catch (error) {
      console.error('Error getting file stream:', error);
      throw new InternalServerErrorException('Could not read file from storage');
    }
  }

  async deleteFile(fileKey: string): Promise<void> {
    try {
      const command = new DeleteObjectCommand({
        Bucket: this.target.bucket,
        Key: fileKey,
      });
      await this.s3Client.send(command);
    } catch (error) {
      console.error('Error deleting file:', error);
      throw new InternalServerErrorException('Could not delete file from storage');
    }
  }
}
