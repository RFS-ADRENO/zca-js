import { ZaloApiError } from "../Errors/ZaloApiError.js";
import { apiFactory } from "../utils.js";

export type GetAliasListV2Response = {
    items: {
        userId: string;
        alias: string;
    }[];
    updateTime: string;
    hasMore?: boolean;
};

export const getAliasListV2Factory = apiFactory<GetAliasListV2Response>()((api, ctx, utils) => {
    const serviceURL = utils.makeURL(`${api.zpwServiceMap.alias[0]}/api/alias/list/v2`);

    /**
     * Get alias list (v2)
     *
     * Uses Zalo Web's `/api/alias/list/v2` endpoint (cmd 12205), which returns
     * `hasMore` for pagination and includes extended/stranger aliases.
     *
     * @param count Page size (default: 100)
     * @param page Page number (default: 1)
     *
     * @throws {ZaloApiError}
     */
    return async function getAliasListV2(count: number = 100, page: number = 1) {
        const params = {
            page,
            count,
            src: -1,
            imei: ctx.imei,
        };

        const encryptedParams = utils.encodeAES(JSON.stringify(params));
        if (!encryptedParams) throw new ZaloApiError("Failed to encrypt params");

        const response = await utils.request(utils.makeURL(serviceURL, { params: encryptedParams }), {
            method: "GET",
        });

        return utils.resolve(response);
    };
});
