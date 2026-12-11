import type { CreationOptional, InferAttributes, InferCreationAttributes } from 'sequelize'
import {
  AllowNull,
  BelongsTo,
  Column,
  DataType,
  ForeignKey,
  HasMany,
  Model,
  Table,
} from 'sequelize-typescript'
import {
  extendTypes,
  defineGraphqlGeneConfig,
  defineField,
  defineType,
  defineEnum,
  defineInput,
} from 'graphql-gene'
import { getQueryIncludeOf, markGeneHydrationInclude } from '@graphql-gene/plugin-sequelize'
import { OrderItem } from '../OrderItem/OrderItem.model'
import { OrderNote } from '../OrderNote/OrderNote.model'
import { Address } from '../Address/Address.model'

export
@Table
class Order extends Model<InferAttributes<Order>, InferCreationAttributes<Order>> {
  declare id: CreationOptional<number>

  @AllowNull(false)
  @Column(DataType.STRING)
  declare status: string

  @AllowNull(false)
  @Column(DataType.DECIMAL)
  declare tax: number

  @AllowNull(false)
  @Column(DataType.DECIMAL)
  declare subtotal: number

  @AllowNull(false)
  @Column(DataType.DECIMAL)
  declare total: number

  @HasMany(() => OrderItem)
  declare items: OrderItem[] | null

  @HasMany(() => OrderNote)
  declare notes: OrderNote[] | null

  @ForeignKey(() => Address)
  @Column(DataType.INTEGER)
  declare addressId: number | null

  @BelongsTo(() => Address)
  declare address: Address | null

  static readonly geneConfig = defineGraphqlGeneConfig(Order, {
    includeTimestamps: ['updatedAt'],
  })
}

export const UpdateOrderStatusOutput = defineType({
  message: 'MessageOutput!',
  order: 'Order',
})

export const OrderStatusEnum = defineEnum(['cart', 'shipping', 'payment', 'paid', 'shipped'])

export const MessageOutput = defineType({
  type: 'MessageTypeEnum!',
  text: 'String!',
})

export const MessageTypeEnum = defineEnum(['info', 'success', 'warning', 'error'])

// Test case: We also support GraphQL inputs
export const SomeOtherInput = defineInput({
  status: 'OrderStatusEnum!',
})

extendTypes({
  Query: {
    order: {
      resolver: 'default',
      returnType: 'Order',
    },
  },

  Mutation: {
    updateOrderStatus: {
      args: { id: 'String!', status: 'OrderStatusEnum!', someOtherInput: 'SomeOtherInput' },

      async resolver({ info, args, context }) {
        let messageType: (typeof MessageTypeEnum)[number] = 'success'
        let text = 'Status updated successfully.'
        let order: Order | null = null

        if (Number.isNaN(Number(args.id))) {
          messageType = 'error'
          text = 'Status could not be updated.'
        } else {
          const findOptions = getQueryIncludeOf(info, 'Order', {
            lookFromOperationRoot: true,
            context,
          })
          order = await Order.findOne({ ...findOptions, where: { id: args.id } })

          // Just pretend to update the status
          order?.setDataValue('status', args.status)
        }
        return {
          message: { type: messageType, text },
          order,
        }
      },
      returnType: 'UpdateOrderStatusOutput!',
    },
  },

  Order: {
    fieldAddedWithExtendTypes: {
      args: { prefix: 'String!', separator: 'String!' },
      /**
       * Make sure that we can use data from the `source` and `args` options. This is tested
       * in the integration tests, but will also go through the type checks.
       */
      resolver: ({ source, args }) => `${args.prefix}${args.separator}${source.status}`,
      returnType: 'String!',
    },

    /**
     * This is to ensure that using the deprecated method `defineField` is still valid. It will
     * be raised by the "types:check" script in the CI if it starts throwing Typescript errors.
     */
    hasUsedDeprecatedDefineField: defineField({
      args: { input: 'String!' },
      resolver: ({ source, args }) => !!(source?.status && args.input),
      returnType: 'Boolean!',
    }),

    itemTotalQuantity: {
      returnType: 'Int!',

      /**
       * Since `itemTotalQuantity` depends on the `items` association, we need to ensure it is
       * included in the findOptions even if the client doesn't select it.
       */
      findOptions({ findOptions }) {
        findOptions.include = findOptions.include || []
        if (!findOptions.include.some(opt => opt.association === 'items')) {
          findOptions.include.push(markGeneHydrationInclude({ association: 'items' }))
        }
      },
      resolver: ({ source }) =>
        source.items?.items?.reduce((sum, item) => sum + (item.quantity ?? 0), 0) ?? 0,
    },

    /**
     * Typing regression guard: returning a HasMany `GeneAssociationList` item as a Sequelize
     * model `returnType` must type-check without an assertion (e.g. `source.items?.items[0]` as
     * `OrderItem`). Do not remove this field without replacing it with an equivalent type-level
     * check — it catches `ToGqlSource` nested association items becoming incompatible with the
     * related model instance type.
     */
    firstItem: {
      returnType: 'OrderItem',

      findOptions({ findOptions }) {
        findOptions.include = findOptions.include || []
        if (!findOptions.include.some(opt => opt.association === 'items')) {
          findOptions.include.push(markGeneHydrationInclude({ association: 'items' }))
        }
      },
      resolver: ({ source }) => source.items?.items[0] ?? null,
    },
  },
})
