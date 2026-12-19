import { HttpException, HttpStatus } from '@nestjs/common';
import { ErrorCode } from '../enums/error-code.enum';
import { GlobalExceptionFilter } from './global-exception.filter';

function createHost() {
  const reply = {
    status: jest.fn().mockReturnThis(),
    send: jest.fn().mockReturnThis(),
    header: jest.fn().mockReturnThis(),
  };
  const host = {
    switchToHttp: () => ({
      getResponse: () => reply,
      getRequest: () => ({}),
    }),
  };
  return { reply, host };
}

describe('GlobalExceptionFilter — plain-string HttpException mapping', () => {
  const filter = new GlobalExceptionFilter();

  it.each([
    [HttpStatus.BAD_REQUEST, ErrorCode.VALIDATION_ERROR],
    [HttpStatus.UNAUTHORIZED, ErrorCode.UNAUTHORIZED],
    [HttpStatus.FORBIDDEN, ErrorCode.FORBIDDEN],
    [HttpStatus.NOT_FOUND, ErrorCode.RESOURCE_NOT_FOUND],
    [HttpStatus.CONFLICT, ErrorCode.DUPLICATE_RESOURCE],
    [HttpStatus.UNPROCESSABLE_ENTITY, ErrorCode.VALIDATION_ERROR],
    [HttpStatus.TOO_MANY_REQUESTS, ErrorCode.RATE_LIMIT_EXCEEDED],
    [HttpStatus.INTERNAL_SERVER_ERROR, ErrorCode.INTERNAL_SERVER_ERROR],
    [HttpStatus.IM_A_TEAPOT, ErrorCode.INTERNAL_SERVER_ERROR],
  ])(
    'status %d with a string response → error_code %s and the exception message',
    (status, expectedCode) => {
      const { reply, host } = createHost();
      const exception = new HttpException('plain message', status);

      filter.catch(exception, host as never);

      expect(reply.status).toHaveBeenCalledWith(status);
      expect(reply.send).toHaveBeenCalledWith({
        statusCode: status,
        error_code: expectedCode,
        message: 'plain message',
      });
      expect(reply.header).not.toHaveBeenCalled();
    },
  );
});
